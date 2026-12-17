package main

// Consumables (including arrows) and enchants for the upgrade planner: resolve what the user typed, and the sim
// operations that add or remove one consumable or put one enchant on.

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"github.com/wowsims/forever/sim/core/proto"
)

// ---------------------------------------------------------------------------
// Consumables
// ---------------------------------------------------------------------------

// ConsumeOp adds one consumable to the character's consumes (replacing whatever it can't be used alongside), or with
// Remove takes it away. Ammo means ID is an arrow (HunterOptions.Ammo) rather than a consumable.
type ConsumeOp struct {
	ID     int32 `json:"id"`
	Ammo   bool  `json:"ammo,omitempty"`
	Remove bool  `json:"remove,omitempty"`
}

type ConsumeInfo struct {
	Query string `json:"query"`
	ID    int32  `json:"id,omitempty"`
	Name  string `json:"name,omitempty"`
	Icon  string `json:"icon,omitempty"`
	Kind  string `json:"kind,omitempty"` // Arrow, Potion, Flask, Elixir, Food, Scroll, Explosive, Imbue, …
	Ammo  bool   `json:"ammo,omitempty"`
	// InSpec: the link already uses it, so its value is what removing it loses.
	InSpec bool `json:"inSpec,omitempty"`
	// Replaces names what adding it pushes out (same slot or exclusive group), if anything.
	Replaces []string `json:"replaces,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
	Error    string   `json:"error,omitempty"`
}

var consumeKinds = map[proto.ConsumableType]string{
	proto.ConsumableType_ConsumableTypePotion: "Potion", proto.ConsumableType_ConsumableTypeFlask: "Flask",
	proto.ConsumableType_ConsumableTypeFood: "Food", proto.ConsumableType_ConsumableTypeScroll: "Scroll",
	proto.ConsumableType_ConsumableTypeExplosive: "Explosive", proto.ConsumableType_ConsumableTypeImbue: "Weapon imbue",
	proto.ConsumableType_ConsumableTypeOther: "Other", proto.ConsumableType_ConsumableTypeHerb: "Herb",
	proto.ConsumableType_ConsumableTypeDevice: "Device", proto.ConsumableType_ConsumableTypeElixir: "Elixir",
	proto.ConsumableType_ConsumableTypeConjured: "Conjured", proto.ConsumableType_ConsumableTypeWeaponImbue: "Weapon imbue",
}

var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)

func normName(s string) string { return nonAlnum.ReplaceAllString(strings.ToLower(s), "") }

// ammoName turns "ThoriumHeadedArrow" into "Thorium Headed Arrow".
func ammoName(enum string) string {
	var b strings.Builder
	for i, r := range enum {
		if i > 0 && unicode.IsUpper(r) {
			b.WriteByte(' ')
		}
		b.WriteRune(r)
	}
	return b.String()
}

func lookupAmmo(q string) (int32, string, bool) {
	n := normName(q)
	id, idErr := strconv.Atoi(strings.TrimSpace(q))
	if m := reWowhead.FindStringSubmatch(q); m != nil {
		id, idErr = strconv.Atoi(m[1])
	}
	for v, name := range proto.HunterOptions_Ammo_name {
		if v == 0 {
			continue
		}
		if (idErr == nil && int32(id) == v) || normName(name) == n {
			return v, ammoName(name), true
		}
	}
	return 0, "", false
}

func (d *db) lookupConsumable(q string) *proto.Consumable {
	if m := reWowhead.FindStringSubmatch(q); m != nil {
		id, _ := strconv.Atoi(m[1])
		return d.consumables[int32(id)]
	}
	if id, err := strconv.Atoi(strings.TrimSpace(q)); err == nil {
		return d.consumables[int32(id)]
	}
	if c := d.consByName[strings.ToLower(strings.TrimSpace(q))]; c != nil {
		return c
	}
	n := normName(q)
	for _, c := range d.consumables {
		if normName(c.Name) == n {
			return c
		}
	}
	return nil
}

func hasPotionClass(c *proto.Consumable, pc proto.PotionClass) bool {
	for _, x := range c.PotionClasses {
		if x == pc {
			return true
		}
	}
	return false
}

func cloneConsumes(p *proto.Player) *proto.ConsumesSpec {
	if p.Consumables == nil {
		p.Consumables = &proto.ConsumesSpec{}
	}
	return p.Consumables
}

func without(ids []int32, drop func(int32) bool) []int32 {
	var out []int32
	for _, id := range ids {
		if !drop(id) {
			out = append(out, id)
		}
	}
	return out
}

// consumeIDs lists every consumable the spec names (each field), for display and "already used" checks.
func consumeIDs(c *proto.ConsumesSpec) []int32 {
	if c == nil {
		return nil
	}
	ids := []int32{c.FlaskId, c.FoodId, c.ConjuredId, c.ExplosiveId, c.MhImbueId, c.OhImbueId, c.MhWeaponImbueId, c.OhWeaponImbueId,
		c.ResourcePotId, c.DefensivePotId, c.OffensivePotId}
	ids = append(ids, c.ElixirIds...)
	ids = append(ids, c.ExtraIds...)
	return without(ids, func(id int32) bool { return id == 0 })
}

// removeConsume takes id out of every field of the spec.
func removeConsume(c *proto.ConsumesSpec, drop func(int32) bool) {
	for _, f := range []*int32{&c.FlaskId, &c.FoodId, &c.ConjuredId, &c.ExplosiveId, &c.MhImbueId, &c.OhImbueId,
		&c.MhWeaponImbueId, &c.OhWeaponImbueId, &c.ResourcePotId, &c.DefensivePotId, &c.OffensivePotId,
		&c.SwapMhImbueId, &c.SwapOhImbueId, &c.SwapMhWeaponImbueId, &c.SwapOhWeaponImbueId} {
		if *f != 0 && drop(*f) {
			*f = 0
		}
	}
	c.ElixirIds = without(c.ElixirIds, drop)
	c.ExtraIds = without(c.ExtraIds, drop)
	c.Potions = without(c.Potions, drop)
	c.ConjuredItems = without(c.ConjuredItems, drop)
}

// addConsume puts consumable x into its field, returning the ids it pushed out.
func addConsume(d *db, p *proto.Player, x *proto.Consumable) []int32 {
	c := cloneConsumes(p)
	var replaced []int32
	set := func(f *int32) {
		if *f != 0 && *f != x.Id {
			replaced = append(replaced, *f)
		}
		*f = x.Id
	}
	// Anything in the same exclusive group can't be used alongside it.
	if x.GroupKey != "" {
		removeConsume(c, func(id int32) bool {
			if o := d.consumables[id]; o != nil && id != x.Id && o.GroupKey == x.GroupKey {
				replaced = append(replaced, id)
				return true
			}
			return false
		})
	}
	hasOH := false
	if eq := p.GetEquipment().GetItems(); len(eq) > int(proto.ItemSlot_ItemSlotOffHand) && eq[proto.ItemSlot_ItemSlotOffHand] != nil {
		hasOH = eq[proto.ItemSlot_ItemSlotOffHand].Id != 0
	}
	switch x.Type {
	case proto.ConsumableType_ConsumableTypePotion:
		switch {
		case hasPotionClass(x, proto.PotionClass_PotionClassOffensive):
			set(&c.OffensivePotId)
		case hasPotionClass(x, proto.PotionClass_PotionClassDefensive) && !hasPotionClass(x, proto.PotionClass_PotionClassResource):
			set(&c.DefensivePotId)
		default:
			set(&c.ResourcePotId)
		}
	case proto.ConsumableType_ConsumableTypeFlask:
		set(&c.FlaskId)
	case proto.ConsumableType_ConsumableTypeFood:
		set(&c.FoodId)
	case proto.ConsumableType_ConsumableTypeExplosive:
		set(&c.ExplosiveId)
	case proto.ConsumableType_ConsumableTypeConjured:
		set(&c.ConjuredId)
	case proto.ConsumableType_ConsumableTypeImbue:
		set(&c.MhImbueId)
		if hasOH {
			set(&c.OhImbueId)
		}
	case proto.ConsumableType_ConsumableTypeWeaponImbue:
		set(&c.MhWeaponImbueId)
		if hasOH {
			set(&c.OhWeaponImbueId)
		}
	case proto.ConsumableType_ConsumableTypeElixir:
		if !containsID(c.ElixirIds, x.Id) {
			c.ElixirIds = append([]int32{x.Id}, c.ElixirIds...)
		}
	default:
		if !containsID(c.ExtraIds, x.Id) {
			c.ExtraIds = append([]int32{x.Id}, c.ExtraIds...)
		}
	}
	return replaced
}

func containsID(ids []int32, id int32) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}

func ammoOf(p *proto.Player) proto.HunterOptions_Ammo {
	if co := p.GetHunter().GetOptions().GetClassOptions(); co != nil {
		return co.Ammo
	}
	return proto.HunterOptions_AmmoNone
}

func setAmmo(p *proto.Player, a proto.HunterOptions_Ammo) {
	h := p.GetHunter()
	if h == nil {
		h = &proto.Hunter{}
		p.Spec = &proto.Player_Hunter{Hunter: h}
	}
	if h.Options == nil {
		h.Options = &proto.Hunter_Options{}
	}
	if h.Options.ClassOptions == nil {
		h.Options.ClassOptions = &proto.HunterOptions{}
	}
	h.Options.ClassOptions.Ammo = a
}

// applyConsume applies op to the player (a clone; the caller's settings are untouched).
func applyConsume(p *proto.Player, op ConsumeOp) []int32 {
	if op.Ammo {
		old := ammoOf(p)
		if op.Remove {
			setAmmo(p, proto.HunterOptions_AmmoNone)
			return nil
		}
		setAmmo(p, proto.HunterOptions_Ammo(op.ID))
		if old != 0 && int32(old) != op.ID {
			return []int32{int32(old)}
		}
		return nil
	}
	d := getDB()
	if op.Remove {
		removeConsume(cloneConsumes(p), func(id int32) bool { return id == op.ID })
		return nil
	}
	x := d.consumables[op.ID]
	if x == nil {
		return nil
	}
	return addConsume(d, p, x)
}

// APIResolveConsumes resolves consumable and arrow names against the database and the link's consumes.
func APIResolveConsumes(settingsJSON []byte, queries []string) ([]ConsumeInfo, error) {
	s := &proto.IndividualSimSettings{}
	if err := protoIn.Unmarshal(settingsJSON, s); err != nil {
		return nil, err
	}
	d := getDB()
	player := orEmpty(s.Player)
	var out []ConsumeInfo
	for _, q := range queries {
		q = strings.TrimSpace(q)
		if q == "" || strings.HasPrefix(q, "#") {
			continue
		}
		info := ConsumeInfo{Query: q}
		if id, name, ok := lookupAmmo(q); ok {
			info.ID, info.Name, info.Kind, info.Ammo = id, name, "Arrow", true
			cur := ammoOf(player)
			info.InSpec = int32(cur) == id
			if !info.InSpec && cur != 0 {
				info.Replaces = []string{ammoName(cur.String())}
			}
			out = append(out, info)
			continue
		}
		x := d.lookupConsumable(q)
		if x == nil {
			info.Error = "not a consumable the sim knows (or it does nothing the sim models)"
			out = append(out, info)
			continue
		}
		info.ID, info.Name, info.Icon = x.Id, x.Name, x.Icon
		info.Kind = consumeKinds[x.Type]
		if info.Kind == "" {
			info.Kind = "Other"
		}
		if len(x.ClassAllowlist) > 0 && !containsClass(x.ClassAllowlist, proto.Class_ClassHunter) {
			info.Warnings = append(info.Warnings, "not usable by Hunters")
		}
		info.InSpec = containsID(consumeIDs(player.Consumables), x.Id)
		if !info.InSpec {
			// What adding it would push out, worked out on a scratch copy.
			scratch := &proto.Player{Consumables: cloneSpec(player.Consumables), Equipment: player.Equipment}
			for _, id := range addConsume(d, scratch, x) {
				if o := d.consumables[id]; o != nil {
					info.Replaces = append(info.Replaces, o.Name)
				} else {
					info.Replaces = append(info.Replaces, fmt.Sprint(id))
				}
			}
		}
		out = append(out, info)
	}
	return out, nil
}

func containsClass(cs []proto.Class, c proto.Class) bool {
	for _, x := range cs {
		if x == c {
			return true
		}
	}
	return false
}

func cloneSpec(c *proto.ConsumesSpec) *proto.ConsumesSpec {
	if c == nil {
		return &proto.ConsumesSpec{}
	}
	b, _ := protoOut.Marshal(c)
	o := &proto.ConsumesSpec{}
	_ = protoIn.Unmarshal(b, o)
	return o
}

// ---------------------------------------------------------------------------
// Enchants
// ---------------------------------------------------------------------------

type EnchantOp struct {
	Slot   int32 `json:"slot"`
	Effect int32 `json:"effect"`
}

type EnchantSlot struct {
	Slot int32 `json:"slot"`
	// Item is the item in the slot; Current/CurrentName its enchant now.
	Item        string `json:"item"`
	Current     int32  `json:"current,omitempty"`
	CurrentName string `json:"currentName,omitempty"`
	Already     bool   `json:"already,omitempty"` // the slot already has this enchant
}

type EnchantInfo struct {
	Query  string `json:"query"`
	Effect int32  `json:"effect,omitempty"`
	Name   string `json:"name,omitempty"`
	Icon   string `json:"icon,omitempty"`
	// ItemID is the enchant's own item (a scope, armor kit or arcanum) or, for an Enchanting spell, the formula.
	ItemID int32 `json:"itemId,omitempty"`
	// CastSpell is the spell that applies it: for an Enchanting enchant, the spell whose reagents it costs.
	CastSpell int32 `json:"castSpell,omitempty"`
	// Kind: "enchanting" (an Enchanting spell: pay for its materials and a tip), "quest" (a quest reward such as an
	// Arcanum from a Libram quest) or "item" (buy or craft the item).
	QuestID   int32  `json:"questId,omitempty"`
	QuestName string `json:"questName,omitempty"`
	QuestZone string `json:"questZone,omitempty"`
	Kind     string        `json:"kind,omitempty"`
	SlotName string        `json:"slotName,omitempty"`
	Slots    []EnchantSlot `json:"slots,omitempty"`
	ReqProf  string        `json:"reqProfession,omitempty"`
	// For an item enchant: the profession that crafts it, and whether a vendor sells it.
	CraftedBy  string  `json:"craftedBy,omitempty"`
	CraftSpell int32   `json:"craftSpell,omitempty"`
	Vendor    bool     `json:"vendor,omitempty"`
	Warnings  []string `json:"warnings,omitempty"`
	Error    string        `json:"error,omitempty"`
}

var (
	reSpell    = regexp.MustCompile(`spell[=/](\d+)`)
	reSlotSpec = regexp.MustCompile(`\s*\(([^)]+)\)\s*$`)
)

// slotWords maps what a user may write in "(Head)" to the slots it means.
var slotWords = map[string][]proto.ItemSlot{
	"head": {proto.ItemSlot_ItemSlotHead}, "helm": {proto.ItemSlot_ItemSlotHead},
	"neck": {proto.ItemSlot_ItemSlotNeck}, "necklace": {proto.ItemSlot_ItemSlotNeck},
	"shoulder": {proto.ItemSlot_ItemSlotShoulder}, "shoulders": {proto.ItemSlot_ItemSlotShoulder},
	"back": {proto.ItemSlot_ItemSlotBack}, "cloak": {proto.ItemSlot_ItemSlotBack},
	"chest": {proto.ItemSlot_ItemSlotChest},
	"wrist": {proto.ItemSlot_ItemSlotWrist}, "wrists": {proto.ItemSlot_ItemSlotWrist}, "bracer": {proto.ItemSlot_ItemSlotWrist}, "bracers": {proto.ItemSlot_ItemSlotWrist},
	"hands": {proto.ItemSlot_ItemSlotHands}, "hand": {proto.ItemSlot_ItemSlotHands}, "gloves": {proto.ItemSlot_ItemSlotHands},
	"waist": {proto.ItemSlot_ItemSlotWaist}, "belt": {proto.ItemSlot_ItemSlotWaist},
	"legs": {proto.ItemSlot_ItemSlotLegs}, "leg": {proto.ItemSlot_ItemSlotLegs}, "pants": {proto.ItemSlot_ItemSlotLegs},
	"feet": {proto.ItemSlot_ItemSlotFeet}, "boots": {proto.ItemSlot_ItemSlotFeet},
	"ring": {proto.ItemSlot_ItemSlotFinger1, proto.ItemSlot_ItemSlotFinger2}, "finger": {proto.ItemSlot_ItemSlotFinger1, proto.ItemSlot_ItemSlotFinger2},
	"ring 1": {proto.ItemSlot_ItemSlotFinger1}, "ring 2": {proto.ItemSlot_ItemSlotFinger2},
	"main hand": {proto.ItemSlot_ItemSlotMainHand}, "mainhand": {proto.ItemSlot_ItemSlotMainHand}, "mh": {proto.ItemSlot_ItemSlotMainHand},
	"off hand": {proto.ItemSlot_ItemSlotOffHand}, "offhand": {proto.ItemSlot_ItemSlotOffHand}, "oh": {proto.ItemSlot_ItemSlotOffHand},
	"weapon": {proto.ItemSlot_ItemSlotMainHand, proto.ItemSlot_ItemSlotOffHand},
	"ranged": {proto.ItemSlot_ItemSlotRanged}, "bow": {proto.ItemSlot_ItemSlotRanged}, "gun": {proto.ItemSlot_ItemSlotRanged},
}

// enchantSlots lists the slots enchant e can go on.
func enchantSlots(e *proto.UIEnchant) []proto.ItemSlot {
	var out []proto.ItemSlot
	for _, t := range append([]proto.ItemType{e.Type}, e.ExtraTypes...) {
		switch t {
		case proto.ItemType_ItemTypeHead:
			out = append(out, proto.ItemSlot_ItemSlotHead)
		case proto.ItemType_ItemTypeNeck:
			out = append(out, proto.ItemSlot_ItemSlotNeck)
		case proto.ItemType_ItemTypeShoulder:
			out = append(out, proto.ItemSlot_ItemSlotShoulder)
		case proto.ItemType_ItemTypeBack:
			out = append(out, proto.ItemSlot_ItemSlotBack)
		case proto.ItemType_ItemTypeChest:
			out = append(out, proto.ItemSlot_ItemSlotChest)
		case proto.ItemType_ItemTypeWrist:
			out = append(out, proto.ItemSlot_ItemSlotWrist)
		case proto.ItemType_ItemTypeHands:
			out = append(out, proto.ItemSlot_ItemSlotHands)
		case proto.ItemType_ItemTypeWaist:
			out = append(out, proto.ItemSlot_ItemSlotWaist)
		case proto.ItemType_ItemTypeLegs:
			out = append(out, proto.ItemSlot_ItemSlotLegs)
		case proto.ItemType_ItemTypeFeet:
			out = append(out, proto.ItemSlot_ItemSlotFeet)
		case proto.ItemType_ItemTypeFinger:
			out = append(out, proto.ItemSlot_ItemSlotFinger1, proto.ItemSlot_ItemSlotFinger2)
		case proto.ItemType_ItemTypeWeapon:
			out = append(out, proto.ItemSlot_ItemSlotMainHand)
			if e.EnchantType != proto.EnchantType_EnchantTypeTwoHand {
				out = append(out, proto.ItemSlot_ItemSlotOffHand)
			}
		case proto.ItemType_ItemTypeRanged:
			out = append(out, proto.ItemSlot_ItemSlotRanged)
		}
	}
	return out
}

func (d *db) enchantName(effect int32) string {
	for _, e := range d.enchants {
		if e.EffectId == effect {
			return e.Name
		}
	}
	return fmt.Sprintf("enchant %d", effect)
}

// matchEnchants finds the enchants a query names: "Enchant Boots - Greater Agility", "Greater Agility" (every slot it
// exists for), "Biznicks 247x128 Accurascope", or a Wowhead item=/spell= link or id.
func (d *db) matchEnchants(q string) []*proto.UIEnchant {
	var out []*proto.UIEnchant
	seen := map[string]bool{}
	add := func(e *proto.UIEnchant) {
		k := fmt.Sprint(e.EffectId, "/", e.Type)
		if !seen[k] {
			seen[k] = true
			out = append(out, e)
		}
	}
	idMatch := func(id int32, spell bool) {
		for _, e := range d.enchants {
			if (!spell && e.ItemId == id) || (spell && (e.SpellId == id || containsID(e.ApplySpellIds, id))) {
				add(e)
			}
		}
	}
	if m := reSpell.FindStringSubmatch(q); m != nil {
		id, _ := strconv.Atoi(m[1])
		idMatch(int32(id), true)
		return out
	}
	if m := reWowhead.FindStringSubmatch(q); m != nil {
		id, _ := strconv.Atoi(m[1])
		idMatch(int32(id), false)
		return out
	}
	if id, err := strconv.Atoi(strings.TrimSpace(q)); err == nil {
		idMatch(int32(id), false)
		if len(out) == 0 {
			idMatch(int32(id), true)
		}
		return out
	}
	n := normName(q)
	for _, e := range d.enchants {
		if normName(e.Name) == n {
			add(e)
		}
	}
	if len(out) == 0 { // "Greater Agility": the part after "Enchant <Slot> - "
		for _, e := range d.enchants {
			if i := strings.Index(e.Name, " - "); i > 0 && normName(e.Name[i+3:]) == n {
				add(e)
			}
		}
	}
	return out
}

// APIResolveEnchants resolves enchant queries and describes the equipped item in each slot they can go on.
func APIResolveEnchants(settingsJSON []byte, queries []string) ([]EnchantInfo, error) {
	s := &proto.IndividualSimSettings{}
	if err := protoIn.Unmarshal(settingsJSON, s); err != nil {
		return nil, err
	}
	d := getDB()
	eq := orEmpty(s.Player).GetEquipment().GetItems()
	var out []EnchantInfo
	for _, q := range queries {
		q = strings.TrimSpace(q)
		if q == "" || strings.HasPrefix(q, "#") {
			continue
		}
		// "Arcanum of Rapidity (Head)": only that slot.
		var only []proto.ItemSlot
		name := q
		if m := reSlotSpec.FindStringSubmatch(q); m != nil {
			w := strings.ToLower(strings.TrimSpace(m[1]))
			if slots, ok := slotWords[w]; ok {
				only, name = slots, strings.TrimSpace(q[:len(q)-len(m[0])])
			} else {
				out = append(out, EnchantInfo{Query: q, Error: fmt.Sprintf("%q isn't a slot (try Head, Legs, Chest, Wrist, Hands, Feet, Back, Main Hand, Off Hand or Ranged)", m[1])})
				continue
			}
		}
		matches := d.matchEnchants(name)
		if len(matches) == 0 {
			out = append(out, EnchantInfo{Query: q, Error: "no enchant by that name in the wowsims database"})
			continue
		}
		for _, e := range matches {
			info := EnchantInfo{Query: q, Effect: e.EffectId, Name: e.Name, Icon: e.Icon, ItemID: e.ItemId, SlotName: slotNames[e.Type]}
			if e.Type == proto.ItemType_ItemTypeWeapon && e.EnchantType == proto.EnchantType_EnchantTypeTwoHand {
				info.SlotName = "Two-Hand"
			}
			if len(e.ApplySpellIds) > 0 {
				info.CastSpell = e.ApplySpellIds[0]
			} else {
				info.CastSpell = e.SpellId
			}
			info.Kind = "item"
			if strings.HasPrefix(e.Name, "Enchant ") {
				info.Kind = "enchanting"
			} else {
				for _, src := range e.Sources {
					switch x := src.Source.(type) {
					case *proto.UIItemSource_Quest:
						info.Kind, info.QuestID, info.QuestName, info.QuestZone = "quest", x.Quest.Id, x.Quest.Name, d.zoneName(x.Quest.ZoneId)
					case *proto.UIItemSource_Crafted:
						if x.Crafted.Profession != proto.Profession_Enchanting {
							info.CraftedBy = trimEnum(x.Crafted.Profession.String(), "Profession")
							info.CraftSpell = x.Crafted.SpellId
						}
					case *proto.UIItemSource_SoldBy:
						info.Vendor = true
					}
				}
			}
			if e.RequiredProfession != proto.Profession_ProfessionUnknown {
				info.ReqProf = trimEnum(e.RequiredProfession.String(), "Profession")
			}
			if len(e.ClassAllowlist) > 0 && !containsClass(e.ClassAllowlist, proto.Class_ClassHunter) {
				info.Warnings = append(info.Warnings, "not usable by Hunters")
			}
			for _, slot := range enchantSlots(e) {
				if len(only) > 0 && !containsSlot(only, slot) {
					continue
				}
				if int(slot) >= len(eq) || eq[slot] == nil || eq[slot].Id == 0 {
					continue
				}
				it := d.items[eq[slot].Id]
				if it == nil {
					continue
				}
				if e.EnchantType == proto.EnchantType_EnchantTypeTwoHand && it.HandType != proto.HandType_HandTypeTwoHand {
					continue
				}
				if e.Type == proto.ItemType_ItemTypeWeapon && it.Type != proto.ItemType_ItemTypeWeapon {
					continue // an off-hand that isn't a weapon
				}
				es := EnchantSlot{Slot: int32(slot), Item: it.Name, Current: eq[slot].Enchant, Already: eq[slot].Enchant == e.EffectId}
				if es.Current != 0 {
					es.CurrentName = d.enchantName(es.Current)
				}
				info.Slots = append(info.Slots, es)
			}
			if len(info.Slots) == 0 {
				info.Error = "nothing equipped that it can go on"
				if len(only) > 0 {
					fits := false
					for _, sl := range enchantSlots(e) {
						fits = fits || containsSlot(only, sl)
					}
					if !fits {
						info.Error = fmt.Sprintf("it doesn't go in that slot (it goes on %s)", slotList(enchantSlots(e)))
					} else {
						info.Error = "nothing equipped in that slot"
					}
				}
			}
			out = append(out, info)
		}
	}
	return out, nil
}

func containsSlot(slots []proto.ItemSlot, s proto.ItemSlot) bool {
	for _, x := range slots {
		if x == s {
			return true
		}
	}
	return false
}

var slotLabels = []string{"Head", "Neck", "Shoulder", "Back", "Chest", "Wrist", "Hands", "Waist", "Legs", "Feet",
	"Ring 1", "Ring 2", "Trinket 1", "Trinket 2", "Main Hand", "Off Hand", "Ranged"}

func slotList(slots []proto.ItemSlot) string {
	var names []string
	for _, s := range slots {
		if int(s) < len(slotLabels) {
			names = append(names, slotLabels[s])
		}
	}
	return strings.Join(names, " or ")
}
