// Package main is the gear optimizer's simulation engine. It is built inside a checkout of
// github.com/wowsims/forever (see scripts/build-wasm.sh), compiled with the `with_db` tag so the
// whole item database is embedded, and exposed to the browser as WebAssembly (main_wasm.go) or
// run natively as a CLI for testing (main_cli.go).
//
// Everything crosses the boundary as JSON so the front end needs no protobuf code.
package main

import (
	"bytes"
	"compress/zlib"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/wowsims/forever/assets/database"
	"github.com/wowsims/forever/sim/common"
	"github.com/wowsims/forever/sim/core"
	"github.com/wowsims/forever/sim/core/proto"
	"github.com/wowsims/forever/sim/core/stats"
	_ "github.com/wowsims/forever/sim/encounters"
	"github.com/wowsims/forever/sim/hunter"
	"google.golang.org/protobuf/encoding/protojson"
	googleProto "google.golang.org/protobuf/proto"
)

const defaultIterations = 3000

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

type db struct {
	items    map[int32]*proto.UIItem
	byName   map[string][]*proto.UIItem
	suffixes map[int32]*proto.ItemRandomSuffix
	zones    map[int32]string
	npcs     map[int32]*proto.UINPC
	factions map[int32]string

	enchants    []*proto.UIEnchant
	consumables map[int32]*proto.Consumable
	consByName  map[string]*proto.Consumable
}

var (
	dbOnce sync.Once
	theDB  *db
)

func register() {
	hunter.RegisterHunter()
	common.RegisterAllEffects()
}

func getDB() *db {
	dbOnce.Do(func() {
		raw := database.Load()
		d := &db{
			items:    make(map[int32]*proto.UIItem, len(raw.Items)),
			byName:   map[string][]*proto.UIItem{},
			suffixes: map[int32]*proto.ItemRandomSuffix{},
			zones:    map[int32]string{},
			npcs:     map[int32]*proto.UINPC{},
			factions: map[int32]string{},

			enchants:    raw.Enchants,
			consumables: map[int32]*proto.Consumable{},
			consByName:  map[string]*proto.Consumable{},
		}
		for _, c := range raw.Consumables {
			d.consumables[c.Id] = c
			d.consByName[strings.ToLower(strings.TrimSpace(c.Name))] = c
		}
		for _, it := range raw.Items {
			d.items[it.Id] = it
			k := strings.ToLower(strings.TrimSpace(it.Name))
			d.byName[k] = append(d.byName[k], it)
		}
		for _, s := range raw.RandomSuffixes {
			d.suffixes[s.Id] = s
		}
		for _, z := range raw.Zones {
			d.zones[z.Id] = z.Name
		}
		for _, n := range raw.Npcs {
			d.npcs[n.Id] = n
		}
		for _, f := range raw.Factions {
			d.factions[f.Id] = f.Name
		}
		theDB = d
	})
	return theDB
}

// ---------------------------------------------------------------------------
// Link decoding
// ---------------------------------------------------------------------------

// decodeLink turns a wowsims share link (…/hunter/dps/#<base64 zlib proto>) into settings.
func decodeLink(link string) (*proto.IndividualSimSettings, error) {
	link = strings.TrimSpace(link)
	i := strings.LastIndex(link, "#")
	if i < 0 || i == len(link)-1 {
		return nil, errors.New("that doesn't look like a wowsims link: it has no #… part")
	}
	enc := link[i+1:]
	var raw []byte
	var err error
	for _, e := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if raw, err = e.DecodeString(enc); err == nil {
			break
		}
	}
	if err != nil {
		return nil, fmt.Errorf("cannot decode link: %w", err)
	}
	r, err := zlib.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("cannot decompress link: %w", err)
	}
	defer r.Close()
	buf, err := io.ReadAll(r)
	if err != nil {
		return nil, fmt.Errorf("cannot decompress link: %w", err)
	}
	s := &proto.IndividualSimSettings{}
	if err := googleProto.Unmarshal(buf, s); err != nil {
		return nil, fmt.Errorf("cannot read link settings: %w", err)
	}
	if s.Player == nil {
		return nil, errors.New("the link holds no player")
	}
	if s.Player.Class != proto.Class_ClassHunter {
		return nil, fmt.Errorf("the link is for a %s; this tool sims Hunters", strings.TrimPrefix(s.Player.Class.String(), "Class"))
	}
	return s, nil
}

// ---------------------------------------------------------------------------
// Requests (mirrors wowsims cmd/wowsimcli individualSimRequest — what the site sends)
// ---------------------------------------------------------------------------

func orEmpty[M googleProto.Message](m M) M {
	if m.ProtoReflect().IsValid() {
		return m
	}
	return m.ProtoReflect().Type().New().Interface().(M)
}

func defaultTarget() *proto.Target {
	t := core.FreshDefaultTargetConfig()
	t.Id, t.Name = 31146, "Raid Target"
	t.Stats[stats.Health] = 1428900
	t.Stats[stats.BlockValue] = 54
	return t
}

func buildRequest(s *proto.IndividualSimSettings, player *proto.Player, iterations int32, seed int64) *proto.RaidSimRequest {
	if player.Profession1 != proto.Profession_Enchanting && player.Profession2 != proto.Profession_Enchanting {
		for _, slot := range []proto.ItemSlot{proto.ItemSlot_ItemSlotFinger1, proto.ItemSlot_ItemSlotFinger2} {
			if items := player.GetEquipment().GetItems(); int(slot) < len(items) && items[slot] != nil {
				items[slot].Enchant = 0
			}
		}
	}
	raid := core.SinglePlayerRaidProto(player, orEmpty(s.PartyBuffs), orEmpty(s.RaidBuffs), orEmpty(s.Debuffs))
	for len(raid.Parties) < 5 {
		raid.Parties = append(raid.Parties, &proto.Party{})
	}
	raid.Tanks = s.Tanks
	raid.TargetDummies = s.TargetDummies
	enc := s.Encounter
	switch {
	case enc == nil:
		enc = &proto.Encounter{Duration: 180, DurationVariation: 5, ExecuteProportion_20: 0.2, ExecuteProportion_35: 0.35, Targets: []*proto.Target{defaultTarget()}}
	case len(enc.Targets) == 0:
		enc = googleProto.Clone(enc).(*proto.Encounter)
		enc.Targets = []*proto.Target{defaultTarget()}
	}
	if iterations <= 0 {
		iterations = defaultIterations
	}
	if seed == 0 {
		seed = 1337
	}
	return &proto.RaidSimRequest{
		Raid:       raid,
		Encounter:  enc,
		SimOptions: &proto.SimOptions{Iterations: iterations, RandomSeed: seed},
		Type:       proto.SimType_SimTypeIndividual,
	}
}

// ---------------------------------------------------------------------------
// Item info
// ---------------------------------------------------------------------------

type Swap struct {
	Slot   int32 `json:"slot"`
	ID     int32 `json:"id"`
	Suffix int32 `json:"suffix,omitempty"`
}

type Source struct {
	Kind   string `json:"kind"` // crafted | drop | quest | vendor | rep | pvp
	Text   string `json:"text"`
	Zone   string `json:"zone,omitempty"`
	Raid   bool   `json:"raid,omitempty"`
	Prof   string `json:"profession,omitempty"`
	Spell  int32  `json:"spellId,omitempty"`
	RepLvl string `json:"repLevel,omitempty"`
	NpcID  int32  `json:"npcId,omitempty"`
	Npc    string `json:"npc,omitempty"`
	Trash  bool   `json:"trash,omitempty"`
}

type ItemInfo struct {
	Query       string    `json:"query,omitempty"`
	ID          int32     `json:"id"`
	Suffix      int32     `json:"suffix,omitempty"`
	SuffixName  string    `json:"suffixName,omitempty"`
	Name        string    `json:"name"`
	Icon        string    `json:"icon,omitempty"`
	Ilvl        int32     `json:"ilvl"`
	ReqLvl      int32     `json:"reqLevel,omitempty"`
	Quality     string    `json:"quality"`
	Phase       int32     `json:"phase,omitempty"`
	SlotName    string    `json:"slotName"`
	Sources     []Source  `json:"sources"`
	Warnings    []string  `json:"warnings,omitempty"`
	Error       string    `json:"error,omitempty"`
	SuffixOpts  []int32   `json:"suffixOptions,omitempty"`
	SwapOptions [][]Swap  `json:"swapOptions,omitempty"` // each option is one way to equip it
	Equipped    *EquipRef `json:"equipped,omitempty"`
	SetName     string    `json:"setName,omitempty"`
	SetID       int32     `json:"setId,omitempty"`
	Ranged      bool      `json:"ranged,omitempty"`        // bow/gun/crossbow/thrown slot item
	ReqProf     string    `json:"reqProfession,omitempty"` // profession needed to equip
	Unique      bool      `json:"unique,omitempty"`
	WeaponSpeed float64   `json:"weaponSpeed,omitempty"` // seconds, for weapons and ranged weapons
}

type EquipRef struct {
	Slot int32 `json:"slot"`
}

var slotNames = map[proto.ItemType]string{
	proto.ItemType_ItemTypeHead: "Head", proto.ItemType_ItemTypeNeck: "Neck", proto.ItemType_ItemTypeShoulder: "Shoulder",
	proto.ItemType_ItemTypeBack: "Back", proto.ItemType_ItemTypeChest: "Chest", proto.ItemType_ItemTypeWrist: "Wrist",
	proto.ItemType_ItemTypeHands: "Hands", proto.ItemType_ItemTypeWaist: "Waist", proto.ItemType_ItemTypeLegs: "Legs",
	proto.ItemType_ItemTypeFeet: "Feet", proto.ItemType_ItemTypeFinger: "Finger", proto.ItemType_ItemTypeTrinket: "Trinket",
	proto.ItemType_ItemTypeWeapon: "Weapon", proto.ItemType_ItemTypeRanged: "Ranged",
}

func trimEnum(s, prefix string) string { return strings.TrimPrefix(s, prefix) }

func (d *db) zoneName(id int32) string {
	if id <= 0 {
		return ""
	}
	return d.zones[id]
}

func (d *db) sources(it *proto.UIItem) []Source {
	var out []Source
	for _, src := range it.Sources {
		switch s := src.Source.(type) {
		case *proto.UIItemSource_Crafted:
			p := trimEnum(s.Crafted.Profession.String(), "Profession")
			out = append(out, Source{Kind: "crafted", Text: "Crafted: " + p, Prof: p, Spell: s.Crafted.SpellId})
		case *proto.UIItemSource_Drop:
			dr := s.Drop
			zone := d.zoneName(dr.ZoneId)
			who := dr.OtherName
			npc := ""
			if n := d.npcs[dr.NpcId]; n != nil {
				npc = n.Name
				who = n.Name
				if zone == "" {
					zone = d.zoneName(n.ZoneId)
				}
			}
			if who == "" {
				who = "Drop"
			}
			txt := "Drop: " + who
			if zone != "" && zone != who {
				txt += " — " + zone
			}
			if dr.Category != "" {
				txt += " (" + dr.Category + ")"
			}
			out = append(out, Source{Kind: "drop", Text: txt, Zone: zone, Raid: dr.Difficulty == proto.DungeonDifficulty_DifficultyRaid,
				NpcID: dr.NpcId, Npc: npc, Trash: strings.EqualFold(dr.OtherName, "Trash")})
		case *proto.UIItemSource_Quest:
			zone := d.zoneName(s.Quest.ZoneId)
			txt := "Quest: " + s.Quest.Name
			if zone != "" {
				txt += " — " + zone
			}
			out = append(out, Source{Kind: "quest", Text: txt, Zone: zone})
		case *proto.UIItemSource_SoldBy:
			zone := d.zoneName(s.SoldBy.ZoneId)
			txt := "Vendor: " + s.SoldBy.NpcName
			if zone != "" {
				txt += " — " + zone
			}
			out = append(out, Source{Kind: "vendor", Text: txt, Zone: zone})
		case *proto.UIItemSource_Rep:
			lvl := trimEnum(s.Rep.RepLevel.String(), "RepLevel")
			name := d.factions[s.Rep.RepFactionId]
			if name == "" {
				name = fmt.Sprintf("faction %d", s.Rep.RepFactionId)
			}
			out = append(out, Source{Kind: "rep", Text: "Reputation: " + name + " — " + lvl, RepLvl: lvl})
		case *proto.UIItemSource_Pvp:
			out = append(out, Source{Kind: "pvp", Text: "PvP reward"})
		}
	}
	return out
}

var (
	reWowhead = regexp.MustCompile(`item[=/](\d+)`)
	reIDSfx   = regexp.MustCompile(`^(\d+)\s*(?:[:/]\s*(-?\d+))?$`)
	reRand    = regexp.MustCompile(`rand=(-?\d+)`)
)

// resolve parses one user query: an item id, "id:suffixId", a Wowhead link, or an item name.
func (d *db) resolve(q string) (*proto.UIItem, int32, error) {
	q = strings.TrimSpace(q)
	if m := reWowhead.FindStringSubmatch(q); m != nil {
		id, _ := strconv.Atoi(m[1])
		var sfx int32
		if r := reRand.FindStringSubmatch(q); r != nil {
			v, _ := strconv.Atoi(r[1])
			sfx = int32(v)
		}
		if it := d.items[int32(id)]; it != nil {
			return it, sfx, nil
		}
		return nil, 0, fmt.Errorf("item %d is not in the wowsims database (it may have no stats the sim uses)", id)
	}
	if m := reIDSfx.FindStringSubmatch(q); m != nil {
		id, _ := strconv.Atoi(m[1])
		var sfx int32
		if m[2] != "" {
			v, _ := strconv.Atoi(m[2])
			sfx = int32(v)
		}
		if it := d.items[int32(id)]; it != nil {
			return it, sfx, nil
		}
		return nil, 0, fmt.Errorf("item %d is not in the wowsims database", id)
	}
	// Name, optionally with a random suffix: "Sentinel's Medallion of the Monkey".
	name := strings.ToLower(q)
	if its := d.byName[name]; len(its) > 0 {
		return bestOf(its), 0, nil
	}
	if i := strings.LastIndex(name, " of "); i > 0 {
		base, sfxName := name[:i], strings.TrimSpace(name[i+1:])
		if its := d.byName[base]; len(its) > 0 {
			it := bestOf(its)
			for _, sid := range it.RandomSuffixOptions {
				if s := d.suffixes[sid]; s != nil && strings.EqualFold(s.Name, sfxName) {
					return it, sid, nil
				}
			}
		}
	}
	return nil, 0, fmt.Errorf("no item named %q", q)
}

// bestOf picks the highest item level among same-named items.
func bestOf(its []*proto.UIItem) *proto.UIItem {
	sort.Slice(its, func(i, j int) bool { return its[i].Ilvl > its[j].Ilvl })
	return its[0]
}

func (d *db) info(it *proto.UIItem, sfx int32) ItemInfo {
	info := ItemInfo{
		ID: it.Id, Suffix: sfx, Name: it.Name, Icon: it.Icon, Ilvl: it.Ilvl, ReqLvl: it.ReqLvl, Phase: it.Phase,
		Quality: trimEnum(it.Quality.String(), "ItemQuality"), SlotName: slotNames[it.Type], Sources: d.sources(it),
		SuffixOpts: it.RandomSuffixOptions, SetName: it.SetName, SetID: it.SetId,
		Ranged: it.Type == proto.ItemType_ItemTypeRanged, Unique: it.Unique, WeaponSpeed: it.WeaponSpeed,
	}
	if it.RequiredProfession != proto.Profession_ProfessionUnknown {
		info.ReqProf = trimEnum(it.RequiredProfession.String(), "Profession")
	}
	if info.Ilvl == 0 {
		if base := it.ScalingOptions[0]; base != nil {
			info.Ilvl = base.Ilvl
		}
	}
	if sfx != 0 {
		if s := d.suffixes[sfx]; s != nil {
			info.SuffixName = s.Name
			info.Name = it.Name + " " + s.Name
		}
	}
	if it.Type == proto.ItemType_ItemTypeWeapon && it.HandType == proto.HandType_HandTypeTwoHand {
		info.SlotName = "Two-Hand"
	}
	if len(it.ClassAllowlist) > 0 {
		ok := false
		for _, c := range it.ClassAllowlist {
			ok = ok || c == proto.Class_ClassHunter
		}
		if !ok {
			info.Warnings = append(info.Warnings, "not usable by Hunters")
		}
	}
	if it.ArmorType == proto.ArmorType_ArmorTypePlate {
		info.Warnings = append(info.Warnings, "plate: Hunters can't wear it")
	}
	return info
}

// swapOptions lists the ways to equip item it (with suffix sfx) into equipment eq.
func swapOptions(it *proto.UIItem, sfx int32, eq []*proto.ItemSpec) [][]Swap {
	sw := func(slot proto.ItemSlot) Swap { return Swap{Slot: int32(slot), ID: it.Id, Suffix: sfx} }
	empty := func(slot proto.ItemSlot) Swap { return Swap{Slot: int32(slot), ID: 0} }
	equippedAt := func(slot proto.ItemSlot) int32 {
		if int(slot) < len(eq) && eq[slot] != nil {
			return eq[slot].Id
		}
		return 0
	}
	switch it.Type {
	case proto.ItemType_ItemTypeHead:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotHead)}}
	case proto.ItemType_ItemTypeNeck:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotNeck)}}
	case proto.ItemType_ItemTypeShoulder:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotShoulder)}}
	case proto.ItemType_ItemTypeBack:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotBack)}}
	case proto.ItemType_ItemTypeChest:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotChest)}}
	case proto.ItemType_ItemTypeWrist:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotWrist)}}
	case proto.ItemType_ItemTypeHands:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotHands)}}
	case proto.ItemType_ItemTypeWaist:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotWaist)}}
	case proto.ItemType_ItemTypeLegs:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotLegs)}}
	case proto.ItemType_ItemTypeFeet:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotFeet)}}
	case proto.ItemType_ItemTypeRanged:
		return [][]Swap{{sw(proto.ItemSlot_ItemSlotRanged)}}
	case proto.ItemType_ItemTypeFinger, proto.ItemType_ItemTypeTrinket:
		a, b := proto.ItemSlot_ItemSlotFinger1, proto.ItemSlot_ItemSlotFinger2
		if it.Type == proto.ItemType_ItemTypeTrinket {
			a, b = proto.ItemSlot_ItemSlotTrinket1, proto.ItemSlot_ItemSlotTrinket2
		}
		var out [][]Swap
		// A unique item already worn in the other slot can't be doubled up.
		if !(it.Unique && equippedAt(b) == it.Id) {
			out = append(out, []Swap{sw(a)})
		}
		if !(it.Unique && equippedAt(a) == it.Id) {
			out = append(out, []Swap{sw(b)})
		}
		return out
	case proto.ItemType_ItemTypeWeapon:
		switch it.HandType {
		case proto.HandType_HandTypeTwoHand:
			return [][]Swap{{sw(proto.ItemSlot_ItemSlotMainHand), empty(proto.ItemSlot_ItemSlotOffHand)}}
		case proto.HandType_HandTypeMainHand:
			return [][]Swap{{sw(proto.ItemSlot_ItemSlotMainHand)}}
		case proto.HandType_HandTypeOffHand:
			return [][]Swap{{sw(proto.ItemSlot_ItemSlotOffHand)}}
		default: // one-hand: either hand
			return [][]Swap{{sw(proto.ItemSlot_ItemSlotMainHand)}, {sw(proto.ItemSlot_ItemSlotOffHand)}}
		}
	}
	return nil
}

// ---------------------------------------------------------------------------
// Public API (JSON in / JSON out)
// ---------------------------------------------------------------------------

type DecodeResult struct {
	Settings json.RawMessage `json:"settings"` // protojson IndividualSimSettings
	Name     string          `json:"name,omitempty"`
	Race     string          `json:"race"`
	Prof1    string          `json:"profession1,omitempty"`
	Prof2    string          `json:"profession2,omitempty"`
	Equipped []EquippedItem  `json:"equipped"`
	Warnings []string        `json:"warnings,omitempty"`
}

type EquippedItem struct {
	Slot int32    `json:"slot"`
	Info ItemInfo `json:"item"`
}

var protoOut = protojson.MarshalOptions{}
var protoIn = protojson.UnmarshalOptions{DiscardUnknown: true}

// APIDecode decodes a link and describes the character.
func APIDecode(link string) (*DecodeResult, error) {
	s, err := decodeLink(link)
	if err != nil {
		return nil, err
	}
	d := getDB()
	raw, err := protoOut.Marshal(s)
	if err != nil {
		return nil, err
	}
	p := s.Player
	res := &DecodeResult{
		Settings: raw, Name: p.Name, Race: trimEnum(p.Race.String(), "Race"),
		Prof1: trimEnum(p.Profession1.String(), "Profession"), Prof2: trimEnum(p.Profession2.String(), "Profession"),
	}
	for slot, spec := range p.GetEquipment().GetItems() {
		if spec == nil || spec.Id == 0 {
			continue
		}
		it := d.items[spec.Id]
		if it == nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("equipped item %d is not in the database", spec.Id))
			continue
		}
		res.Equipped = append(res.Equipped, EquippedItem{Slot: int32(slot), Info: d.info(it, spec.RandomSuffix)})
	}
	if rot := p.Rotation; rot == nil || (rot.Type != proto.APLRotation_TypeAPL && len(rot.PriorityList) == 0) {
		res.Warnings = append(res.Warnings, "the link's rotation is not an APL; open the sim, switch the rotation to APL, and re-export the link for accurate results")
	}
	return res, nil
}

// APIResolve resolves candidate item queries against the database and lists ways to equip each.
func APIResolve(settingsJSON []byte, queries []string) ([]ItemInfo, error) {
	s := &proto.IndividualSimSettings{}
	if err := protoIn.Unmarshal(settingsJSON, s); err != nil {
		return nil, err
	}
	d := getDB()
	eq := s.GetPlayer().GetEquipment().GetItems()
	var out []ItemInfo
	for _, q := range queries {
		q = strings.TrimSpace(q)
		if q == "" || strings.HasPrefix(q, "#") {
			continue
		}
		it, sfx, err := d.resolve(q)
		if err != nil {
			out = append(out, ItemInfo{Query: q, Error: err.Error()})
			continue
		}
		suffixes := []int32{sfx}
		if sfx == 0 && len(it.RandomSuffixOptions) > 0 {
			// No suffix given: try every suffix the item can roll; the front end keeps the best.
			suffixes = it.RandomSuffixOptions
		}
		for _, sx := range suffixes {
			info := d.info(it, sx)
			info.Query = q
			info.SwapOptions = swapOptions(it, sx, eq)
			if len(info.SwapOptions) == 0 {
				info.Error = "the sim can't equip this item type"
			}
			// Flag items already worn.
			for slot, spec := range eq {
				if spec != nil && spec.Id == it.Id && spec.RandomSuffix == sx {
					info.Equipped = &EquipRef{Slot: int32(slot)}
				}
			}
			out = append(out, info)
		}
	}
	return out, nil
}

type SimInput struct {
	Settings   json.RawMessage `json:"settings"`
	Swaps      []Swap          `json:"swaps"`
	Iterations int32           `json:"iterations"`
	Seed       int64           `json:"seed"`
	// KeepEnchants carries over the enchant of the slot's current item (you'd re-enchant an upgrade).
	KeepEnchants bool `json:"keepEnchants"`
	// BonusStats adds raw stats (indexed by proto.Stat) on top of gear, for diagnosing stat values.
	BonusStats map[int]float64 `json:"bonusStats,omitempty"`
	// Potions and ConjuredItems replace the link's lists (the wowsims site fills them in when it sims).
	Potions       []int32 `json:"potions,omitempty"`
	ConjuredItems []int32 `json:"conjuredItems,omitempty"`
	ResourcePot   int32   `json:"resourcePot,omitempty"`
	// ReplaceGear sims exactly the swaps as the whole gear set (every other slot empty).
	ReplaceGear bool `json:"replaceGear,omitempty"`
	// Consume adds (or with Remove, takes away) one consumable or arrow; see extras.go.
	Consume *ConsumeOp `json:"consume,omitempty"`
	// Enchants put enchants (by effect id) on the items in those slots.
	Enchants []EnchantOp `json:"enchants,omitempty"`
}

type SimOutput struct {
	DPS   float64 `json:"dps"`
	Stdev float64 `json:"stdev"`
	// OomSeconds is the average time per fight the Hunter spends out of mana.
	OomSeconds float64 `json:"oomSeconds"`
	Error      string  `json:"error,omitempty"`
}

// APISim runs one sim of the settings with the swaps applied.
func APISim(in SimInput) SimOutput {
	s := &proto.IndividualSimSettings{}
	if err := protoIn.Unmarshal(in.Settings, s); err != nil {
		return SimOutput{Error: err.Error()}
	}
	player := googleProto.Clone(orEmpty(s.Player)).(*proto.Player)
	base := player.Equipment
	if in.ReplaceGear {
		base = nil
	}
	player.Equipment = gearSpec(base, in.Swaps, in.KeepEnchants)
	// Equipping a one-hander or off-hand while wielding a two-hander drops the two-hander.
	d := getDB()
	mh := player.Equipment.Items[proto.ItemSlot_ItemSlotMainHand]
	oh := player.Equipment.Items[proto.ItemSlot_ItemSlotOffHand]
	if mh != nil && oh != nil && oh.Id != 0 {
		if it := d.items[mh.Id]; it != nil && it.HandType == proto.HandType_HandTypeTwoHand {
			return SimOutput{Error: "needs the main hand two-hander removed first"}
		}
	}
	if len(in.BonusStats) > 0 {
		if player.BonusStats == nil {
			player.BonusStats = &proto.UnitStats{}
		}
		for len(player.BonusStats.Stats) < int(stats.SimStatsLen) {
			player.BonusStats.Stats = append(player.BonusStats.Stats, 0)
		}
		for k, v := range in.BonusStats {
			if k >= 0 && k < len(player.BonusStats.Stats) {
				player.BonusStats.Stats[k] += v
			}
		}
	}
	if len(in.Potions) > 0 || len(in.ConjuredItems) > 0 || in.ResourcePot != 0 {
		if player.Consumables == nil {
			player.Consumables = &proto.ConsumesSpec{}
		}
		player.Consumables.Potions = in.Potions
		player.Consumables.ConjuredItems = in.ConjuredItems
		if in.ResourcePot != 0 {
			player.Consumables.ResourcePotId = in.ResourcePot
		}
	}
	if in.Consume != nil {
		applyConsume(player, *in.Consume)
	}
	for _, e := range in.Enchants {
		if int(e.Slot) < len(player.Equipment.Items) && player.Equipment.Items[e.Slot] != nil {
			player.Equipment.Items[e.Slot].Enchant = e.Effect
		}
	}
	req := buildRequest(s, player, in.Iterations, in.Seed)
	res := core.RunRaidSim(req)
	if res.Error != nil && res.Error.Message != "" {
		return SimOutput{Error: res.Error.Message}
	}
	dps := res.GetRaidMetrics().GetDps()
	out := SimOutput{DPS: dps.GetAvg(), Stdev: dps.GetStdev()}
	if parties := res.GetRaidMetrics().GetParties(); len(parties) > 0 && len(parties[0].GetPlayers()) > 0 {
		out.OomSeconds = parties[0].GetPlayers()[0].GetSecondsOomAvg()
	}
	return out
}
