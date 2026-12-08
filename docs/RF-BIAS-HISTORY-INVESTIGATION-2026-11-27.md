# RF bias history repair — unqualified checkpoint

This checkpoint identifies and repairs one history-contract defect. It is
**not qualified for adoption**: the existing keyed-transmitter work limit
still fails. No circuit, physical assertion, tolerance, refusal limit, or
work ceiling is changed here.

## Demonstrated defect

Base: `b47e7e09ed873b33ca2fd912b21e136decc5e677`.
`RadioFrontEnd.onAccepted()` updates the operating point and says obsolete
RF look-ahead is discarded. The old `RfBand.prune()` only discarded past
entries; it retained both the rejected trial's future and its final `X/t`.
Several accepted bias updates could therefore leave the same old-bias RF
future in place. Board's full-step/two-half-step error estimate also uses
that common RF forcing and does not independently measure this coupling
error.

A read-only 2 ms startup of the original supplier Meissner circuit measured
an active old-bias future as long as 70.106 microseconds, against the band's
1.024 microsecond inner-loop step and 33.039 microsecond tank time constant.
At accepted time 368.418 microseconds, RF remained at 438.524 microseconds
through subsequent accepted bias updates. The maximum future over the full
startup was 121.057 microseconds.

## Narrow candidate and independent controls

The candidate retains the accepted interpolation bracket and its one extra
Catmull–Rom neighbour, discards any more distant future, and restores the
exact retained complex grid state. It neither interpolates `X` onto the
transient grid nor adds a global outer-step ceiling. Impulses contained
only in discarded state become eligible for their replacement integration;
already retained impulses remain consumed.

`test/radio-bias-history.test.mjs` has **4/4 passing** controls. The same
tests with the original `prune()` body give **1 pass / 3 failures**:

- Rejected future must not survive acceptance; retained grid state and
  complex phase are unchanged.
- A complex RC envelope follows a switched conductance. The independent
  continuous solution is 0.0837432 V; the old future reports 0.223142 V.
  Refining the retained grid improves agreement. The allowance accounts
  explicitly for two interpolation intervals, BDF2's half-interval
  derivative-history delay at the switch, and its start error.
- An impulse lost with discarded future must be eligible again, without
  duplicating an impulse already in retained state.
- An acceptance with no surplus future leaves continuation state untouched.

## Outstanding gates and limits

The unchanged keyed-transmitter control measures **2436 solves/ms** with
this first repair, above its existing **1800 solves/ms** ceiling. Its
amplitude assertions pass. The deterministic single-oscillator fingerprint
also moves from 949 to 1042 solves; its old fingerprint is preserved while
the algorithm remains under investigation. A justified fingerprint update
would require final repeatability evidence and does not authorize changing
any physical or cost limit.

The 2 ms supplier startup regains quiet RF segments with this repair, but
that short attribution probe is not a settled waveform or frequency
qualification. A public 1 microsecond outer cap also changes the original
circuit from steady RF to bursts, at substantially higher work. Finer outer
steps have not established coupled convergence; one finer run refused RF
runaway. Inner-grid-only refinement never established outer-coupling
convergence. The supplier's historical 820 Hz expectation remains
unqualified, and no replacement is adopted by this checkpoint.

The remaining work is bounded: preserve the direct history controls, remove
unnecessary continuation work without hiding bias changes, pass the keyed
cost gate and existing physical controls, then establish the coupled
supplier behavior independently. This checkpoint makes no merge claim.

## Follow-up measurements (second agent, same day) — still unqualified

The repair itself is unchanged. A fifth control,
`the RC-envelope witness separates the switched-bias solution from the
stale-history one`, checks the band against both closed forms
(e^-2.48 = 0.0837432 V switched, e^-1.5 = 0.2231302 V stale): the repaired
prune passes; the original prune body fails it (0.2231309 V).

### The keyed-transmitter cost is path-dependent, not recomputation

Measured on the keyed fixture (`test/fixtures/rf-remote-netlist.json`,
11–13 ms, local macOS arm64, Node 26):

| Variant | solves/ms | band substeps/ms | band k |
| --- | ---: | ---: | --- |
| original prune (master) | 1126–1237 | 977 | 10 |
| repaired prune | 2436–2463 | 2225 | 9 |
| repaired prune only for discards > 20 µs ahead | 2338 | 1953 | 9 |
| repaired prune until 10.1 ms, original prune after (0 discards in window) | 2296 | 1953 | 9 |
| original prune until 10.1 ms, repaired prune after (102 discards in window) | 1042 | 1062 | 10 |

The extra work is therefore not re-integration of discarded futures. Five
early discards (one at keying, 10.005/10.02 ms) change the startup path.
On that path `_kForBias` sees the band unstable during build-up
(`_tUnstable` = 10.043 ms); on master's path it never does
(`_tUnstable` = -Infinity). Detection engages the loop clamp
(`_loopK` = 9) for `ACTIVE_HOLD_SEC`, as designed. At k = 9 this
class-C band carries a sustained 4-substep (≈2 µs) magnitude ripple of
about 0.3 % on the 5.9 V collector port (k = 8: decays within a few
substeps; k = 10: smaller, irregular). The emitter node follows that ripple,
and the transient controller's error estimate on it (`n5`) halves the outer
step. Forcing the clamp on master's path gives 2396 solves/ms; disabling it
on the expensive path gives 1257; forcing k = 8 gives 185–220. With outer
steps capped at 1 µs and 0.25 µs, original and repaired prunes produce the
same emitter trace (±1.2 mV, no wander), so the wander is numerical.
The existing 1800 solves/ms ceiling was measured on the path where the
instability was never detected.

`LOOP_STEPS` 64 (k = 8 here) passes the keyed gate (185 solves/ms) and every
other `radio-envelope-bands` case except the fingerprint (1843 solves). It
was **not adopted**: it raises the Meissner noise start from 1.9 s to 44 s and
the short-wave oscillator from 8 s to 37 s locally, and no convergence
argument fixes 64 rather than another value.

### The runaway control becomes ~2000x slower

`an RF band that runs away is refused` takes 0.64 s on master and about
1249 s with the repair (rough: local, heavily loaded machine; an earlier note said ~600 s, which was wrong). Both pass. On master the overdriven
(ratio 1.074) transmitter never starts: its bands sit at k = 14 with
20–30 µs of old-bias future retained after every accepted step. With the
repair it starts, runs away, is refused, and the remaining bands then force
very small outer steps; the outcome also depends on the advance chunking
(refusal at 0.0263 ms with 5 µs advances, 0.0355 ms with 50 µs advances).

### Meissner supplier scenario (sb3 `lab-meissner-squegg`)

Repair plus `LOOP_STEPS` 64, sb3 test unchanged: steady 8.8947 V (passes),
reversed silent (passes), squegging RF 2.3e-5–10.25 V (quiet bound passes),
detector 1.90–4.43 V, but the earphone tone is 2197 Hz against the
asserted 820 ± 250 Hz. A separate burst count over 6–9 ms gives 2151 Hz at
the default step and 1980 Hz with a 1 µs outer cap; 0.5 µs and 0.25 µs caps
refuse an RF runaway at 0.78 ms and 0.29 ms (the same early runaway the
sb3 receipt records at 62.5 ns). The repair alone (default `LOOP_STEPS`)
measures 2160 Hz. No converged tone exists, so the 820 Hz assertion is
neither confirmed nor replaceable from this evidence.

### Status

Not qualified for merge: the keyed cost gate and the fingerprint fail, and
the runaway control's run time is not acceptable. Each of these follows from
the repair removing a masking effect (missed instability detection, an
oscillator that never started), not from loosened behaviour in the repair.

## Resolution (2026-12-08, PR #857)

The repair is adopted with two further changes. No physical assertion,
tolerance, refusal limit or work ceiling moved.

**Keyed transmitter.** While the loop clamp holds, a |V| ripple that
reverses at least every other substep, by more than 0.1 %, for three
consecutive 16-substep windows halves that band's loop substep, once
(`_watchLoopRipple`). The class-C exchange ripple trips it. A swing that
is building up or settling does not persist that long, so the 2.5·f0
mixing control stays at 0.41 mV against h2 0.40 V and h3 0.23 V.

The halving is a test of what it assumes. A ripple that belongs to the
exchange is a discretization error of the substep that closes the loop,
so it shrinks at least in proportion to that substep. If the median
ripple over the nine windows after the halving is not at most half the
median over the nine before it, the substep is restored and not halved
again. The keyed transmitter's ripple falls from about 0.4 % to 0.13 %,
so it keeps its halving: 168 solves/ms. sb3-creator's
lab-mixer-direct-conversion band ripples at a median of 0.08 %, right at
the 0.1 % threshold. Without the test it met the persistence condition by
chance and was halved, and at the finer substep it rippled more. Its beat
moved to 6174 Hz against the 6200.8 ± 25 Hz fine-step reference, with
twice the solves. The repaired engine's own 128 ns correction-off
reference gives 6201.3 Hz, so the reference stands. With the test the
band is restored: 6197.6 Hz, at master's cost.

**Overdriven transmitter (runaway control).** Two causes, measured with a
CPU profile and per-substep counters:

- `rotationHz()` re-summed the envelope phase over the whole band history
  on every substep. A band integrating ahead of a long transient trial
  holds up to 20 000 entries, so the work was quadratic: 62 % of the run.
  The sum is now extended from the last entry it covered, in the same
  order, so the results are bit-identical.
- Past its base–collector clamp, the band's swing jumps 5–100 % per
  substep at every substep size. Halving never brought a step under the
  0.35 / 0.7 thresholds, so the band never had the 8 calm substeps it
  needs to coarsen. Phase noise also read as rotations of up to 250 MHz
  in a 0.77 MHz band, which pinned the rotation bound at 1 ns. A band's
  envelope equation is a first-order expansion around its centre, and
  `_own` trusts it only for |s| ≤ ω/2. A growth rate is resolved at
  0.15/σ. So no band now steps finer than 0.15/(ω/2) (`kFloor`: 32 ns at
  0.77 MHz, 2 ns at 12 MHz, and 1 ns from 24 MHz up, so VHF bands are
  unchanged).

The σ > ω band refusal tried first was withdrawn: sb3-creator lessons
reach σ/ω 1.3–3.3 during start-up, and their episodes last as long as
the overdriven transmitter's.

**sb3-creator RF lab suites** (rf, r7b, r7mix, r7mw, r7vhf, r11; sb3 main
1b8337c8). Master: 43 pass, 2 fail (lab-spark-transmitter,
lab-superregen-fm), 1 todo. This branch: the same two fail with the same
assertions, the same todo, and one new failure:
`lab-mixer-metal-detector` "tuned to zero beat: no audible tone", 250.6 Hz
against `< 250`. It comes from the history repair itself (ff323204 alone
gives the same 250.63 Hz), not from the changes since. The assertion counts
mean crossings of the earphone voltage over 4 ms. On master that window
holds 15 mV of slow wobble and one crossing (125 Hz). With the repair it
sits on the wobble's turning point, 0.9 mV of span, and two crossings
count as 250 Hz. Over 20 ms both engines show a sub-audible wobble (span
31 mV on master and 54 mV with the repair, with no tone in either). The
circuit is at zero beat in both. The crossing count of a near-flat trace
is what changed.

Cost, measured locally on macOS arm64 under shared load: the runaway control
takes 14–22 s in the test run (9.8 s wall in a lighter-load probe; 36 s on
the 4-core Linux VPS), against about 1170 s before. What remains is the
transient solve's own attempt backstop: from about 0.105 ms the clamped
band's swing jumps between volts and kilovolts every substep, the transient
step falls below a nanosecond chasing it, and the advance ends with its
backward-Euler finish, after which the 12 MHz band reaches the 20 000-substep
history limit and is refused. lab-mixer-direct-conversion: 168 s CPU
against master's 164 s. The r11 and rf lab files, run side by side: 263 s
CPU against master's 242 s.
