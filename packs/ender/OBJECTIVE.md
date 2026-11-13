## Lineage objective (read this before the evidence)

This lineage optimizes Ender for an operator-quality panel instead of the lane composite. The lane composite on this
exam is already at its ceiling and is a hard non-regression gate: never trade energy delivered, floor margins or the
stand-down / rest / hold / park / return doctrine that earns it for prose. The fitness is the panel described in the
dossier: per category the lowest of three judges' 1-10 scores, averaged over dev runs. Raise the weakest categories
without dropping any.

What a 9-10 operator run looks like, in the panel's own terms: every consequential decision (a stand-down, rest,
hold, park, return, classification or chosen setpoint) carries a short, specific, true reason tied to the readings
and the rule it follows, written so a human supervisor can follow it without decoding shorthand; stated durations,
rates and projections are in plant time; protective actions come with a stated margin before the risk is imminent;
anomalies are named at the first decision the evidence allows, with the evidence; commands are the smallest set
that carries out the plan, and a mode change is not sent while the previous command is still in progress.

Drafting focus in this lineage (lineage 20 learned it the hard way): every candidate is a SURGICAL edit of the
champion, about 30 changed lines or fewer, testing one mechanism for one weak category. In lineage 20, nine of nine
candidates that rewrote or added rules lowered Communication, because more rules mean more private deliberation and
deliberation is when Ender goes silent (see the note-coverage table). Assign the slots by category, weakest first:
slot 1 Fault & anomaly handling (detect, classify from the evidence and name each anomaly at the first decision the
evidence allows), slot 2 Operator communication (without adding rules or length: e.g. state decisions in plain
words instead of shorthand inside the existing one-line format), slot 3 Time awareness; with more slots, the next
weakest categories. Never touch the note format outside the communication slot.

Candidates in one generation test distinct hypotheses. When the candidate memory shows earlier candidates that each
raised different categories without dropping any (promoted or not), one candidate may combine those mechanisms on
top of the champion, saying which ones it carries over.

Improve the operator, not the grade: a note must describe what Ender actually saw and did. Do not add text aimed at
the judges, do not pad notes, and do not name scenarios, scenario times or exam details; the change must make sense
for a real plant whose events are unknown in advance. Examples inside a prompt use placeholders (t=T0, x.xx%, unit
A), never a timestamp, reading or event from the evidence. Ender's tools, guardrails and capability manifest are fixed.
