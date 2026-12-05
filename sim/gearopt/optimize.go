package main

// The gear set optimizer page's engine calls: merge a build link with an encounter link, sim a complete gear set,
// and write wowsims share links for a result.

import (
	"bytes"
	"compress/zlib"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/wowsims/forever/sim/core/proto"
	googleProto "google.golang.org/protobuf/proto"
)

const wowsimsHunterURL = "https://www.wowsims.com/forever/hunter/dps/"

type MergeResult struct {
	Settings json.RawMessage `json:"settings"` // protojson IndividualSimSettings: the build with the encounter, no gear
	Race     string          `json:"race"`
	Prof1    string          `json:"profession1,omitempty"`
	Prof2    string          `json:"profession2,omitempty"`
	Talents  string          `json:"talents"`
	Duration float64         `json:"duration"`
	Targets  []string        `json:"targets"`
	// RotationFrom is "encounter", or "build" when the encounter link holds no rotation.
	RotationFrom string   `json:"rotationFrom"`
	Warnings     []string `json:"warnings,omitempty"`
}

// APIMerge combines a build link (talents, consumables, buffs/debuffs, misc) with an encounter link (the fight and
// the rotation for it). Gear from either link is dropped: the optimizer supplies it. When the encounter link holds no
// rotation, the build link's is used and a warning says so.
func APIMerge(buildLink, encounterLink string) (*MergeResult, error) {
	b, err := decodeLink(buildLink)
	if err != nil {
		return nil, fmt.Errorf("build link: %w", err)
	}
	e, err := decodeLink(encounterLink)
	if err != nil {
		return nil, fmt.Errorf("encounter link: %w", err)
	}
	var warnings []string
	if e.Encounter == nil || len(e.Encounter.Targets) == 0 {
		return nil, errors.New("encounter link: it holds no encounter (export it with the Encounter category ticked)")
	}
	s := googleProto.Clone(b).(*proto.IndividualSimSettings)
	s.Encounter = e.Encounter
	if e.TargetDummies != 0 {
		s.TargetDummies = e.TargetDummies
	}
	if len(e.Tanks) > 0 {
		s.Tanks = e.Tanks
	}
	s.Player.Equipment = &proto.EquipmentSpec{}
	rotationFrom := "encounter"
	if hasRotation(e.Player.GetRotation()) {
		s.Player.Rotation = e.Player.Rotation
		if hasRotation(b.Player.GetRotation()) {
			warnings = append(warnings, "the build link also holds a rotation; the encounter link's is used")
		}
	} else if hasRotation(b.Player.GetRotation()) {
		rotationFrom = "build"
		warnings = append(warnings, "the encounter link holds no rotation, so the build link's is used; export the encounter with the Rotation category ticked (?i=er)")
	} else {
		return nil, errors.New("encounter link: it holds no rotation (export it with the Encounter and Rotation categories ticked)")
	}
	if rot := s.Player.Rotation; rot.Type != proto.APLRotation_TypeAPL && len(rot.PriorityList) == 0 {
		warnings = append(warnings, "the rotation is not an APL; switch it to APL in wowsims and re-export for accurate results")
	}
	if b.Encounter != nil && len(b.Encounter.Targets) > 0 {
		warnings = append(warnings, "the build link also holds an encounter; the encounter link's is used")
	}
	raw, err := protoOut.Marshal(s)
	if err != nil {
		return nil, err
	}
	res := &MergeResult{
		Settings: raw, Race: trimEnum(s.Player.Race.String(), "Race"), Talents: s.Player.TalentsString,
		Prof1: trimEnum(s.Player.Profession1.String(), "Profession"), Prof2: trimEnum(s.Player.Profession2.String(), "Profession"),
		Duration: s.Encounter.Duration, Warnings: warnings, RotationFrom: rotationFrom,
	}
	for _, t := range s.Encounter.Targets {
		res.Targets = append(res.Targets, fmt.Sprintf("%s (level %d)", t.Name, t.Level))
	}
	return res, nil
}

type LinkInput struct {
	Settings json.RawMessage `json:"settings"`
	Gear     []Swap          `json:"gear"`
	// Categories are wowsims link category letters (g gear, t talents, r rotation, c consumes, m misc,
	// x buffs/debuffs, e encounter). Empty means every category.
	Categories string `json:"categories"`
}

// APIEncodeLink writes a wowsims share link for the settings with exactly the given gear.
func APIEncodeLink(in LinkInput) (string, error) {
	s := &proto.IndividualSimSettings{}
	if err := protoIn.Unmarshal(in.Settings, s); err != nil {
		return "", err
	}
	if s.Player == nil {
		s.Player = &proto.Player{}
	}
	s.Player.Equipment = gearSpec(nil, in.Gear, false)
	bin, err := googleProto.Marshal(s)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	w := zlib.NewWriter(&buf)
	if _, err := w.Write(bin); err != nil {
		return "", err
	}
	if err := w.Close(); err != nil {
		return "", err
	}
	url := wowsimsHunterURL
	if c := strings.TrimSpace(in.Categories); c != "" {
		url += "?i=" + c
	}
	return url + "#" + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}

// gearSpec applies swaps to a copy of the equipment (or to empty equipment when base is nil).
func gearSpec(base *proto.EquipmentSpec, swaps []Swap, keepEnchants bool) *proto.EquipmentSpec {
	eq := &proto.EquipmentSpec{}
	if base != nil {
		eq = googleProto.Clone(base).(*proto.EquipmentSpec)
	}
	for len(eq.Items) <= int(proto.ItemSlot_ItemSlotRanged) {
		eq.Items = append(eq.Items, &proto.ItemSpec{})
	}
	for _, sw := range swaps {
		if sw.Slot < 0 || int(sw.Slot) >= len(eq.Items) {
			continue
		}
		old := eq.Items[sw.Slot]
		spec := &proto.ItemSpec{Id: sw.ID, RandomSuffix: sw.Suffix}
		if keepEnchants && old != nil && sw.ID != 0 {
			spec.Enchant = old.Enchant
		}
		eq.Items[sw.Slot] = spec
	}
	return eq
}

// hasRotation reports whether a link carried a rotation (an APL list or a non-default rotation type).
func hasRotation(r *proto.APLRotation) bool {
	return r != nil && (len(r.PriorityList) > 0 || len(r.PrepullActions) > 0 || r.Type != proto.APLRotation_TypeUnknown || r.Simple != nil)
}
