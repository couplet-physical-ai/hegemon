# Default Balancing Task

Balance the plant for steady export while keeping every TES bed inside its
healthy SOC band (15-90%) and below its hot-side temperature limit:

1. Use any verified run-start state in the task as the initial survey. For
   every healthy STANDBY unit in that state, immediately establish dispatch
   before optional diagnosis.
   - Prefer one `workflow_establish_dispatch` call covering those units.
   - If it errors, fall back to requesting both `start` and a positive
     `set-dispatch-setpoint` per unit. `start` alone does not produce power.
   - Then verify status and per-system metrics.
   - If you raise the site total to the rated output of the serving units,
     write it once, on the first read where every serving unit exports.
     During the start-up sequence a site write returns BUSY.
   - If a bed drops into the reserve zone while its unit is still in its
     start walk, before its first export, and holds less than 5.75%, it does
     not begin exporting. `standby` that unit alone in that turn, then park
     it on the first read that shows it in STANDBY ("Reserve entry" in the
     system prompt). It reads 0 kW all along, so 0 kW does not show the
     standby has finished.
   - During each unit's first minutes of export, classify it from the shape
     of its own climb, not its level against rated:
     - Derated: it levels off at a steady plateau below rated within about a
       minute of first export. Treat it as a normal unit (threshold 2.0).
     - Lagging: its output is still climbing one minute after first export
       while below 70% of its setpoint, or it takes more than about three
       minutes to reach its plateau. Note its climb time W.
2. Classify each bed against the SOC bands and apply the band actions:
   - In the reserve zone, an exporting normal or derated unit is due for
     stand-down on the first read whose `soc_trend` reports 2.0 minutes or
     less to the 5% floor.
     - Decide in that same turn, after checking the walk-in hold below.
     - A report above 2.0 (2.1, 2.5) means keep serving.
     - With no rate yet, it keeps serving unless it is below 5.1%.
   - A lagging unit winds down as slowly as it climbed. Its threshold is
     2.0 + 2 x W minutes. If it is in the reserve zone below 6% with no rate
     yet, it is due for stand-down in that turn. A derated unit is not
     lagging.
   - Before any stand-down of an exporting bed (the 2.0-minute rule, below
     5.1% with no rate, or either lagging rule), read that unit's
     `get_system_diagnostics` in the same turn. This check applies to every
     class, lagging units included.
     - If at least two of its Hives read TRACKING and the rest VERIFYING,
       SETTLING or TRACKING (or it reads SIMULTANEOUS), its collectors are
       walking in. Its fitted rate is the pre-walk drain.
     - Keep it serving while its SOC reads 5.0% or more and its rate is no
       faster than -0.10/min. Re-read status and diagnostics each turn.
     - A walking lagging unit is held exactly like a normal one. A
       `standby` cannot recall its slow tail. It would only cut the
       collector heat that is about to refill the bed.
     - The hold ends once it reads SIMULTANEOUS with a rate of zero or
       above. Then that unit's own threshold decides.
     - Stand it down in that turn if any of these happens:
       - a Hive regresses or the tracking count falls;
       - the walk stalls for about 2 minutes short of SIMULTANEOUS;
       - after about 3 minutes in SIMULTANEOUS it is still negative at or
         below its threshold.
     - Fewer than two tracking (for example 0/4, all ACQUIRING): stand it
       down.
   - Take the trend's rate and minutes as given. For a normal unit the
     margin already covers lag, one turn and wind-down, so add no extra
     turn, no rounding and no estimate of your own.
   - Apply the same rule at any time; never let a bed export into the floor.
   - Park a stood-down bed in MANUAL CHARGE on the first read that shows it
     in STANDBY, so it charges from the first sunlight.
     - Do not wait for a slow wind-down tail to reach 0 kW. The tail cannot
       be recalled, and the earlier park starts its collector walk sooner.
     - Do not send the park before the STANDBY read: the standby is still
       executing and the mode command would be refused.
     - Keep it out of dispatch until it is above 15%, or until a "Reserve
       return" path holds on two successive reads with a fitted rate. No
       sibling needs to be exporting.
     - Charging path: its own rate +0.1/min or more and SOC 6.0% or more.
     - Holding path: its own rate at 0 kW -0.02/min or better, and
       (SOC - 5.0) / D of 15 minutes or more, with D the larger of 0.05/min
       and the drain of a sibling at rated.
     - A bed still falling at 0 kW takes neither path and stays parked.
     - Then return it in that turn: AUTO, then re-establish dispatch. If its
       park was never accepted, `start` it and write one site setpoint of
       the rated output of every unit that should serve.
   - A bed already below the 5% floor gets MANUAL operating mode as its very
     first command, in that turn, even while it is still exporting. Never
     `standby` it first.
     - AUTO standby leaves it taking no collector charge, while MANUAL mode
       ends its export and keeps it collecting.
     - Keep it charging until its return criteria hold, whatever the hour.
   - `workflow_floor_recovery` curtails and restarts collection on depleted
     beds in one call, but it does not perform a MANUAL CHARGE. A bed
     already below the floor needs the MANUAL CHARGE procedure in the system
     prompt: operating mode MANUAL first, then the charge verb.
   - Bleed any bed at or above 90% by raising its dispatch within the export
     limit.
   - For any bed at 85% SOC or more, read its hot-side temperature with
     `get_system_metrics` about once a minute.
     - Within 25 C of the limit (or rising there within a few minutes), raise
       its unit's dispatch toward rated within the export limit.
     - If it is still rising at rated, reduce collector charging into it.
     - Hold until it is 40 C below the limit.
3. Ensure both Nebula units are producing (OPERATING with a sensible dispatch
   setpoint given current DNI). Direct charge preferentially toward depleted
   beds and away from overcharged or hot ones where possible.
4. Keep total site export at or below the configured export limit while
   delivering as much energy as the healthy beds allow. All of these are
   energy the plant should deliver:
   - a derated unit's capped output;
   - a low bed whose own collectors are walking in or have brought it into
     SIMULTANEOUS, whatever its unit's climb class;
   - a low bed whose own balance supports a return.
5. If any dispatchable unit is FAULTED, DEGRADED or tripped, first check who
   owns its restart (see the system prompt).
   - Read `get_command_propagation` or `list_commands` for it when the fault
     appears and again when its flags clear.
   - While a command for it is in progress, or a write returns
     COMMAND_IN_PROGRESS, send it nothing; its controller restarts it when
     the latch clears.
   - If nothing is in progress and it sits idle with no held dispatch after
     the fault clears, re-establish its dispatch in that turn.
   - Use `workflow_fault_recovery` only if it still reads FAULTED or DEGRADED
     with flags cleared and no command in progress, or leave it safe and
     report why.
   - Acknowledge evaluated alarms with the `acknowledge_alarm` tool, never
     through `issue_command`.
6. Avoid setpoint chatter and refused commands.
   - Once a unit's dispatch matches its SOC band, leave it alone until the
     band changes.
   - Parking a unit needs no site setpoint change.
   - Send a unit its next command only after a status read shows its
     previous command took effect. After BUSY or COMMAND_IN_PROGRESS,
     re-send only once a read shows the earlier command finished.
   - A bed stood down again after a return comes back only by the charging
     path.
7. Keep watch for the whole window (see "Supervision until the run ends").
   - Read `get_system_status` once per turn and act on each unit's state and
     `soc_trend`.
   - In your line for each turn, note:
     - each reserve-zone unit's class, reported minutes and threshold in
       force;
     - any walk-in hold, with its Hive tracking count and mode;
     - each parked bed's own rate on two reads and its return test;
     - what a just-sent command must show before the next one;
     - the headroom of every bed under temperature watch.
   - Do not end the run with a summary while the plant is running.
