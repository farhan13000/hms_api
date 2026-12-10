// Duplicate detection (spec: "Duplicate detection algorithm"). The database finds candidates (trigram name match,
// same mobile, or same birth year + gender); this file gives each candidate a score out of 100.
//
//   Signal                               Points
//   name similarity                        30   (trigram similarity 0..1 from pg_trgm, instead of the spec's
//                                                Jaro-Winkler + phonetic: no extra library, and it is the same
//                                                index the search uses)
//   date of birth exact (year only = 8)    20   (an estimated DOB only ever counts as a year match)
//   father / husband name                  15   (trigram similarity, when both have one)
//   mobile same                            15   (low on purpose: a whole family shares one mobile)
//   gender same                            10
//   pincode same                           10   (when both have one)
// A different gender caps the score at 50.
//
//   85-100 strong match: POST /patients refuses with 409 DUPLICATE_SUSPECTED unless the counter gives a reason
//   60-84  possible match: shown, never blocks
//   < 60   no warning

export const STRONG_MATCH = 85;
export const POSSIBLE_MATCH = 60;

export type MatchInput = {
  gender: string;
  dob: string; // YYYY-MM-DD
  dobEstimated: boolean;
  mobile: string;
  pincode?: string | null;
};

export type CandidateSignals = MatchInput & {
  /** pg_trgm similarity of the full names, 0..1 */
  nameSimilarity: number;
  /** pg_trgm similarity of the relative names, 0..1; null when either side has none */
  relativeSimilarity: number | null;
};

export type MatchedField = 'name' | 'dob' | 'dobYear' | 'relativeName' | 'mobile' | 'gender' | 'pincode';

export function scoreCandidate(
  input: MatchInput,
  c: CandidateSignals,
): { score: number; matched: MatchedField[] } {
  const matched: MatchedField[] = [];
  let score = 30 * c.nameSimilarity;
  if (c.nameSimilarity >= 0.8) matched.push('name');

  if (input.dob === c.dob && !input.dobEstimated && !c.dobEstimated) {
    score += 20;
    matched.push('dob');
  } else if (input.dob.slice(0, 4) === c.dob.slice(0, 4)) {
    score += 8;
    matched.push('dobYear');
  }

  if (c.relativeSimilarity !== null) {
    score += 15 * c.relativeSimilarity;
    if (c.relativeSimilarity >= 0.8) matched.push('relativeName');
  }
  if (input.mobile === c.mobile) {
    score += 15;
    matched.push('mobile');
  }
  const sameGender = input.gender === c.gender;
  if (sameGender) {
    score += 10;
    matched.push('gender');
  }
  if (input.pincode && c.pincode && input.pincode === c.pincode) {
    score += 10;
    matched.push('pincode');
  }
  if (!sameGender) score = Math.min(score, 50);
  return { score: Math.round(score), matched };
}
