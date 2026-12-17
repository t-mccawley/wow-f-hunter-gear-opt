//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"

	"github.com/wowsims/forever/sim/core"
)

// Each export takes one JSON string and returns one JSON string: {"ok": …} or {"error": "…"}.
func export(name string, fn func(arg string) (any, error)) {
	js.Global().Set(name, js.FuncOf(func(_ js.Value, args []js.Value) (ret any) {
		defer func() {
			if r := recover(); r != nil {
				b, _ := json.Marshal(map[string]any{"error": "sim crashed: " + toString(r)})
				ret = string(b)
			}
		}()
		arg := ""
		if len(args) > 0 {
			arg = args[0].String()
		}
		v, err := fn(arg)
		var b []byte
		if err != nil {
			b, _ = json.Marshal(map[string]any{"error": err.Error()})
		} else {
			b, _ = json.Marshal(map[string]any{"ok": v})
		}
		return string(b)
	}))
}

func toString(r any) string {
	if e, ok := r.(error); ok {
		return e.Error()
	}
	if s, ok := r.(string); ok {
		return s
	}
	b, _ := json.Marshal(r)
	return string(b)
}

func main() {
	core.SetRunningInWasm()
	register()
	getDB()

	export("gearoptDecode", func(link string) (any, error) { return APIDecode(link) })
	export("gearoptResolve", func(arg string) (any, error) {
		var in struct {
			Settings json.RawMessage `json:"settings"`
			Queries  []string        `json:"queries"`
		}
		if err := json.Unmarshal([]byte(arg), &in); err != nil {
			return nil, err
		}
		return APIResolve(in.Settings, in.Queries)
	})
	resolveWith := func(fn func([]byte, []string) (any, error)) func(string) (any, error) {
		return func(arg string) (any, error) {
			var in struct {
				Settings json.RawMessage `json:"settings"`
				Queries  []string        `json:"queries"`
			}
			if err := json.Unmarshal([]byte(arg), &in); err != nil {
				return nil, err
			}
			return fn(in.Settings, in.Queries)
		}
	}
	export("gearoptResolveConsumes", resolveWith(func(s []byte, q []string) (any, error) { return APIResolveConsumes(s, q) }))
	export("gearoptResolveEnchants", resolveWith(func(s []byte, q []string) (any, error) { return APIResolveEnchants(s, q) }))
	export("gearoptSim", func(arg string) (any, error) {
		var in SimInput
		if err := json.Unmarshal([]byte(arg), &in); err != nil {
			return nil, err
		}
		return APISim(in), nil
	})
	export("gearoptMerge", func(arg string) (any, error) {
		var in struct {
			Build     string `json:"build"`
			Encounter string `json:"encounter"`
		}
		if err := json.Unmarshal([]byte(arg), &in); err != nil {
			return nil, err
		}
		return APIMerge(in.Build, in.Encounter)
	})
	export("gearoptLink", func(arg string) (any, error) {
		var in LinkInput
		if err := json.Unmarshal([]byte(arg), &in); err != nil {
			return nil, err
		}
		return APIEncodeLink(in)
	})
	js.Global().Set("gearoptReady", true)
	select {}
}
