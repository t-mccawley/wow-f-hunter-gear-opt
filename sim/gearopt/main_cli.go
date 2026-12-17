//go:build !(js && wasm)

// CLI for testing the engine natively:
//
//	gearopt -link link.txt -items "16462,Hand of Justice,https://www.wowhead.com/classic/item=13965" [-iters 3000]
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

func main() {
	register()
	linkFile := flag.String("link", "", "file holding the wowsims link")
	items := flag.String("items", "", "comma-separated item ids/names, or @file with one per line")
	iters := flag.Int("iters", defaultIterations, "iterations per sim")
	asJSON := flag.Bool("json", false, "print JSON")
	diag := flag.Bool("diag", false, "diagnose: out-of-mana time and the DPS value of each stat (+10)")
	potions := flag.String("potions", "", "comma-separated potion item ids to sim with")
	conjured := flag.String("conjured", "", "comma-separated conjured item ids to sim with")
	resPot := flag.Int("resource-pot", 0, "resource potion id for the APL potion slot")
	consumes := flag.String("consumes", "", "comma-separated consumables/arrows to value one at a time")
	enchants := flag.String("enchants", "", "comma-separated enchants to value one at a time")
	flag.Parse()

	link, err := os.ReadFile(*linkFile)
	must(err)
	dec, err := APIDecode(string(link))
	must(err)
	if !*asJSON {
		fmt.Printf("%s (%s, %s/%s)\n", dec.Name, dec.Race, dec.Prof1, dec.Prof2)
		for _, e := range dec.Equipped {
			fmt.Printf("  slot %2d  %-40s ilvl %d  %s\n", e.Slot, e.Info.Name, e.Info.Ilvl, srcText(e.Info))
		}
		for _, w := range dec.Warnings {
			fmt.Println("  warning:", w)
		}
	}
	var queries []string
	if strings.HasPrefix(*items, "@") {
		b, err := os.ReadFile((*items)[1:])
		must(err)
		queries = strings.Split(string(b), "\n")
	} else if *items != "" {
		queries = strings.Split(*items, ",")
	}
	extra := func(in SimInput) SimInput {
		in.Potions, in.ConjuredItems, in.ResourcePot = ids(*potions), ids(*conjured), int32(*resPot)
		return in
	}
	base := APISim(extra(SimInput{Settings: dec.Settings, Iterations: int32(*iters)}))
	if base.Error != "" {
		must(fmt.Errorf("baseline sim: %s", base.Error))
	}
	if *diag {
		fmt.Printf("\nBaseline %.1f DPS, out of mana %.1f s per fight\n", base.DPS, base.OomSeconds)
		for _, st := range []struct {
			name string
			idx  int
		}{{"Agility", 1}, {"Intellect", 3}, {"Spirit", 13}, {"Hit rating", 17}, {"Crit rating", 18}, {"Ranged AP", 15}, {"Stamina", 2}} {
			o := APISim(extra(SimInput{Settings: dec.Settings, Iterations: int32(*iters), BonusStats: map[int]float64{st.idx: 10}}))
			fmt.Printf("  +10 %-11s %+6.2f DPS   out of mana %.1f s\n", st.name, o.DPS-base.DPS, o.OomSeconds)
		}
	}
	if *consumes != "" {
		cs, err := APIResolveConsumes(dec.Settings, strings.Split(*consumes, ","))
		must(err)
		fmt.Printf("\nConsumables (baseline %.1f):\n", base.DPS)
		for _, c := range cs {
			if c.Error != "" {
				fmt.Printf("  %-32s ERROR %s\n", c.Query, c.Error)
				continue
			}
			o := APISim(extra(SimInput{Settings: dec.Settings, Iterations: int32(*iters), Consume: &ConsumeOp{ID: c.ID, Ammo: c.Ammo, Remove: c.InSpec}}))
			gain := o.DPS - base.DPS
			if c.InSpec {
				gain = -gain
			}
			fmt.Printf("  %-32s %-8s inSpec=%-5v %+7.1f dps  replaces %v %s\n", c.Name, c.Kind, c.InSpec, gain, c.Replaces, o.Error)
		}
	}
	if *enchants != "" {
		es, err := APIResolveEnchants(dec.Settings, strings.Split(*enchants, ","))
		must(err)
		fmt.Printf("\nEnchants (baseline %.1f):\n", base.DPS)
		for _, e := range es {
			if e.Error != "" {
				fmt.Printf("  %-40s ERROR %s\n", e.Query+" → "+e.Name, e.Error)
				continue
			}
			for _, sl := range e.Slots {
				gain := 0.0
				if !sl.Already {
					o := APISim(extra(SimInput{Settings: dec.Settings, Iterations: int32(*iters), Enchants: []EnchantOp{{Slot: sl.Slot, Effect: e.Effect}}}))
					gain = o.DPS - base.DPS
				}
				fmt.Printf("  %-40s slot %2d (%s, now %q) %-10s cast %d item %d %+7.1f dps\n", e.Name, sl.Slot, sl.Item, sl.CurrentName, e.Kind, e.CastSpell, e.ItemID, gain)
			}
		}
	}
	infos, err := APIResolve(dec.Settings, queries)
	must(err)
	type row struct {
		Info  ItemInfo `json:"item"`
		Swap  []Swap   `json:"swap,omitempty"`
		DPS   float64  `json:"dps"`
		Delta float64  `json:"delta"`
		Err   string   `json:"error,omitempty"`
	}
	var rows []row
	for _, in := range infos {
		r := row{Info: in, Err: in.Error, Delta: -1e9}
		for _, opt := range in.SwapOptions {
			o := APISim(extra(SimInput{Settings: dec.Settings, Swaps: opt, Iterations: int32(*iters), KeepEnchants: true}))
			if o.Error != "" {
				r.Err = o.Error
				continue
			}
			if o.DPS-base.DPS > r.Delta {
				r.DPS, r.Delta, r.Swap, r.Err = o.DPS, o.DPS-base.DPS, opt, ""
			}
		}
		rows = append(rows, r)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Delta > rows[j].Delta })
	if *asJSON {
		b, _ := json.MarshalIndent(map[string]any{"baseline": base, "results": rows}, "", "  ")
		fmt.Println(string(b))
		return
	}
	fmt.Printf("\nBaseline DPS: %.1f (±%.1f stdev)\n\n", base.DPS, base.Stdev)
	for _, r := range rows {
		if r.Err != "" {
			fmt.Printf("  %-45s  ERROR %s\n", nameOr(r.Info), r.Err)
			continue
		}
		fmt.Printf("  %-45s %-9s %+7.1f dps  %s\n", r.Info.Name, r.Info.SlotName, r.Delta, srcText(r.Info))
	}
}

func ids(csv string) []int32 {
	var out []int32
	for _, f := range strings.Split(csv, ",") {
		if n, err := strconv.Atoi(strings.TrimSpace(f)); err == nil {
			out = append(out, int32(n))
		}
	}
	return out
}

func nameOr(i ItemInfo) string {
	if i.Name != "" {
		return i.Name
	}
	return i.Query
}

func srcText(i ItemInfo) string {
	var s []string
	for _, x := range i.Sources {
		s = append(s, x.Text)
	}
	return strings.Join(s, "; ")
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}
