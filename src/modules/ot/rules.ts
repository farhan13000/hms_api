// Pure OT rules (A20, spec M09): the WHO checklist items, pre-op readiness, slot overlap, counts, Aldrete, OT time
// blocks. No database here; service.ts / case-service.ts call these and tests check them directly.

export type Stage = 'SIGN_IN' | 'TIME_OUT' | 'SIGN_OUT';
export type ItemDef = { key: string; label: string; allowNa: boolean };
/** An answer to a checklist / pre-op item: done (true), not applicable (the string "NA") or a value such as a time. */
export type Answer = boolean | string;

/** WHO surgical safety checklist (2009), as on spec W5. A hospital adds its own items through ot.checklistExtraItems. */
export const WHO_ITEMS: Record<Stage, readonly ItemDef[]> = {
  SIGN_IN: [
    { key: 'identityConfirmed', label: 'Patient identity confirmed (wristband)', allowNa: false },
    { key: 'siteConfirmed', label: 'Site confirmed', allowNa: false },
    { key: 'procedureConfirmed', label: 'Procedure confirmed', allowNa: false },
    { key: 'consentConfirmed', label: 'Consent confirmed', allowNa: false },
    { key: 'siteMarked', label: 'Site marked', allowNa: true },
    {
      key: 'anaesthesiaMachineChecked',
      label: 'Anaesthesia machine and medication check complete',
      allowNa: true,
    },
    { key: 'pulseOximeterOn', label: 'Pulse oximeter on the patient and working', allowNa: false },
    { key: 'allergyReviewed', label: 'Known allergy reviewed', allowNa: false },
    { key: 'airwayRiskReviewed', label: 'Difficult airway / aspiration risk reviewed', allowNa: false },
    { key: 'bloodLossRiskReviewed', label: 'Risk of > 500 ml blood loss reviewed', allowNa: false },
  ],
  TIME_OUT: [
    { key: 'teamIntroduced', label: 'All team members introduced by name and role', allowNa: false },
    { key: 'identityConfirmed', label: 'Patient, site and procedure confirmed', allowNa: false },
    { key: 'siteConfirmed', label: 'Site / side confirmed', allowNa: false },
    { key: 'procedureConfirmed', label: 'Procedure confirmed', allowNa: false },
    { key: 'antibioticGiven', label: 'Antibiotic prophylaxis given within the window', allowNa: true },
    { key: 'criticalEventsDiscussed', label: 'Anticipated critical events reviewed', allowNa: false },
    { key: 'sterilityConfirmed', label: 'Sterility (indicator results) confirmed', allowNa: false },
    { key: 'imagingDisplayed', label: 'Essential imaging displayed', allowNa: true },
  ],
  SIGN_OUT: [
    { key: 'procedureRecorded', label: 'Name of the procedure recorded', allowNa: false },
    { key: 'countsCorrect', label: 'Instrument, swab and needle counts correct', allowNa: false },
    { key: 'specimenLabelled', label: 'Specimen labelled (with the patient name)', allowNa: true },
    { key: 'equipmentProblemsAddressed', label: 'Equipment problems addressed', allowNa: true },
    { key: 'recoveryConcernsReviewed', label: 'Key concerns for recovery reviewed', allowNa: false },
  ],
};

export function stageItems(stage: Stage, extra: Partial<Record<Stage, readonly ItemDef[]>>): ItemDef[] {
  const own = WHO_ITEMS[stage];
  const keys = new Set(own.map((i) => i.key));
  return [...own, ...(extra[stage] ?? []).filter((i) => !keys.has(i.key))];
}

export type ItemProblem = { key: string; message: string };

/** Every item must be ticked (true), or "NA" where allowed. Unknown keys are refused (a typo must not pass). */
export function checkAnswers(defs: readonly ItemDef[], answers: Record<string, Answer>): ItemProblem[] {
  const problems: ItemProblem[] = [];
  const known = new Set(defs.map((d) => d.key));
  for (const d of defs) {
    const a = answers[d.key];
    if (a === true) continue;
    if (a === 'NA' && d.allowNa) continue;
    problems.push({
      key: d.key,
      message: a === 'NA' ? 'Cannot be marked N/A' : d.allowNa ? 'Tick it or mark N/A' : 'Must be ticked',
    });
  }
  for (const k of Object.keys(answers)) if (!known.has(k)) problems.push({ key: k, message: 'Unknown item' });
  return problems;
}

/** Time-out: when the antibiotic is ticked, it must have been given within the window before now (spec W5). */
export function antibioticProblem(givenAt: Date | null, now: Date, windowMinutes: number): string | null {
  if (!givenAt) return 'The time the antibiotic was given is required';
  const mins = (now.getTime() - givenAt.getTime()) / 60_000;
  if (mins < 0) return 'The antibiotic time is in the future';
  if (mins > windowMinutes)
    return `Given more than ${windowMinutes} min ago: repeat it or mark N/A with a reason`;
  return null;
}

// ---- pre-op ------------------------------------------------------------------------------------------------------

/** Pre-op checklist (spec validation "Pre-op ready", W4 readiness panel). */
export const PREOP_ITEMS: readonly ItemDef[] = [
  { key: 'identityBandOn', label: 'Identity wristband on', allowNa: false },
  { key: 'surgeryConsent', label: 'Surgery consent signed', allowNa: false },
  { key: 'anaesthesiaConsent', label: 'Anaesthesia consent signed', allowNa: true },
  { key: 'bloodConsent', label: 'Blood transfusion consent signed', allowNa: true },
  { key: 'siteMarked', label: 'Operation site marked', allowNa: true },
  { key: 'bloodArranged', label: 'Blood arranged (cross-matched)', allowNa: true },
  { key: 'investigationsReviewed', label: 'Investigations reviewed', allowNa: false },
  { key: 'jewelleryRemoved', label: 'Jewellery, dentures and prostheses removed', allowNa: false },
];

/**
 * What still stops a pre-op checklist: unticked items, a missing NPO time, the site mark marked N/A on a sided
 * operation, the anaesthesia consent marked N/A under anything but local anaesthesia.
 */
export function preopProblems(
  answers: Record<string, Answer>,
  npoSince: Date | null,
  c: { side: string; anaesthesiaType: string },
): ItemProblem[] {
  const problems = checkAnswers(PREOP_ITEMS, answers);
  if (!npoSince) problems.push({ key: 'npoSince', message: 'Nil by mouth since when?' });
  if (answers.siteMarked === 'NA' && c.side !== 'NA') {
    problems.push({ key: 'siteMarked', message: 'A sided operation must have its site marked' });
  }
  if (answers.anaesthesiaConsent === 'NA' && c.anaesthesiaType !== 'LA') {
    problems.push({
      key: 'anaesthesiaConsent',
      message: 'Needed unless the operation is under local anaesthesia',
    });
  }
  return problems;
}

export type PacBrief = { fitness: 'FIT' | 'FIT_WITH_RISK' | 'UNFIT'; validTill: string };

/** Readiness for the OT (spec F7, BR-09): a fit PAC still valid today and a complete pre-op checklist. */
export function readiness(pac: PacBrief | null, preopComplete: boolean, today: string) {
  const missing: string[] = [];
  if (!pac) missing.push('PAC not done');
  else if (pac.fitness === 'UNFIT') missing.push('PAC: not fit for anaesthesia');
  else if (pac.validTill < today) missing.push(`PAC expired on ${pac.validTill}`);
  if (!preopComplete) missing.push('Pre-op checklist incomplete');
  return { ready: missing.length === 0, missing };
}

// ---- schedule ----------------------------------------------------------------------------------------------------

/** Half-open intervals [start, end) overlap; back-to-back slots do not. */
export const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) =>
  aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();

export const addMinutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

// ---- case times --------------------------------------------------------------------------------------------------

export const TIME_EVENTS = ['IN_OT', 'INDUCTION', 'INCISION', 'CLOSURE', 'OUT'] as const;
export type TimeEvent = (typeof TIME_EVENTS)[number];

/** Each event comes after the earlier ones that are recorded (induction may be skipped under local anaesthesia). */
export function timeOrderProblem(event: TimeEvent, at: Date, times: Partial<Record<TimeEvent, Date | null>>) {
  const i = TIME_EVENTS.indexOf(event);
  for (const before of TIME_EVENTS.slice(0, i)) {
    const t = times[before];
    if (t && t.getTime() > at.getTime()) return `${event} cannot be before ${before}`;
  }
  for (const after of TIME_EVENTS.slice(i + 1)) {
    const t = times[after];
    if (t && t.getTime() < at.getTime()) return `${event} cannot be after ${after}`;
  }
  return null;
}

/** OT time charged in started blocks from in-OT to out-of-OT, at least one block. */
export function otBlocks(inAt: Date, outAt: Date, blockMinutes: number): number {
  const mins = Math.max(0, (outAt.getTime() - inAt.getTime()) / 60_000);
  return Math.max(1, Math.ceil(mins / blockMinutes));
}

// ---- counts ------------------------------------------------------------------------------------------------------

export type CountLine = {
  kind: string;
  item: string;
  startQty: number;
  addedQty: number;
  finalQty: number | null;
};

/** Lines whose closing count is missing or differs from start + added (spec BR-11, F9). */
export function countMismatches(lines: readonly CountLine[]) {
  return lines
    .filter((l) => l.finalQty === null || l.finalQty !== l.startQty + l.addedQty)
    .map((l) => ({
      kind: l.kind,
      item: l.item,
      expected: l.startQty + l.addedQty,
      final: l.finalQty,
    }));
}

// ---- PACU --------------------------------------------------------------------------------------------------------

export type Aldrete = {
  activity: number;
  respiration: number;
  circulation: number;
  consciousness: number;
  saturation: number;
};
export const aldreteTotal = (a: Aldrete) =>
  a.activity + a.respiration + a.circulation + a.consciousness + a.saturation;

/** May leave recovery (spec F10): latest Aldrete >= min and pain <= max. */
export function pacuProblem(
  latest: { aldreteTotal: number; pain: number } | null,
  minAldrete: number,
  maxPain: number,
): string | null {
  if (!latest) return 'No recovery score recorded yet';
  if (latest.aldreteTotal < minAldrete) return `Aldrete ${latest.aldreteTotal} is below ${minAldrete}`;
  if (latest.pain > maxPain) return `Pain ${latest.pain} is above ${maxPain}`;
  return null;
}

// ---- identity ----------------------------------------------------------------------------------------------------

/** A wristband / card scan matches when it is the patient's UHID or the stay's IP number (case and spaces ignored). */
export function scanMatches(scan: string, uhid: string, ipNo: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, '').toUpperCase();
  const s = norm(scan);
  return s.length > 0 && (s === norm(uhid) || s === norm(ipNo));
}
