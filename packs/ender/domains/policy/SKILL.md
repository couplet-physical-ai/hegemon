# Policy domain — registry-backed balance-of-plant authoring

You are drafting a mutation of `policy/dispatch-policy.json` in the
plant-agent tree — the `bop-policy.v1` artifact (aperture KB 15,
`15-bop-dispatch-policy.md`; schema published by site-controller). The same
document is edited by site-ems-ui, checked by Hegemon, and evaluated by the
site-controller policy engine. A Hegemon draft is a reviewable working-tree
change, never a deployment.

## Registry-backed action contract

Structural action legality comes from the generated compatibility snapshot
`hegemon/fixtures/policy-action-registry.compatibility.json`. It is generated
from the reviewed builtins in `src/lib/policy-action-registry.ts` and is loaded
by `src/domains/bop-policy.ts`; it is not a permission to issue a live command.
The live controller registry remains authoritative for target bindings,
executor availability, control locks, feature flags, and parameter constraints.
A draft must therefore use the exact command, target scope, and parameter names
in the supplied/site registry inventory and still pass controller validation.

The compatibility snapshot currently contains:

- site: `set_power_setpoint({setpoint_kw})`,
  `set_export_limit({export_kw})`, `set_charge_mode({source, target_kw?})`,
  `start()`, `standby()`, and `stop()`;
- system: `set_power_setpoint({setpoint_kw})` and
  `set_genset_power({power_kw})`;
- block: `set_power_setpoint({setpoint_kw})` and
  `set_dispatch_mode({mode: "follow"})`.

Only eligible live bindings belong in a browser/cloud authoring inventory.
Do not infer a genset, BESS, block, or other target from an id or kind
substring. The compatibility snapshot is structural fallback only; it does
not add live targets and it does not make an unavailable action executable.

`stow_all`, e-stop, fault reset, MANUAL-mode override, raw device writes, and
unreviewed executor commands are absent from the registry and deliberately
inexpressible. Do not route around that boundary.

## Policy and teacher overlays

The registry supplies the structural action vocabulary. Hegemon retains its
teacher-lane overlays on top:

- SOC conditions must stay inside the judged **5–95%** band;
- forecast signals are reserved and rejected;
- priorities must be unique and rule ids lowercase kebab-case;
- the policy remains in the optimization tier beneath safety, protection,
  grid/operator, and contract authority;
- site-controller `/api/v1/policies/validate` remains the deployment
  authority, including live targets and executor checks.

These overlays must not be weakened or replaced by a newer registry snapshot.
The separate teacher covenant and candidate-integrity/lineage gates also remain
in force; this domain does not edit those files.

## Semantics to tune

Tune condition thresholds, time windows, debounce (`for_s`), hysteresis
(`until`), minimum hold, priorities, setpoint magnitudes, and standing
`defaults`. Keep policy behavior calm and deterministic. The engine's warm-up,
UNKNOWN-state handling, actuator arbitration, deadband, and release semantics
remain controller-defined. A draft must never claim it was applied, deployed,
or controller-validated.
