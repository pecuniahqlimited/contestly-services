import { describe, expect, it } from "vitest";
import * as root from "../src/index.js";
import {
  AGE_CONFIRMATION_REQUIRED, AGE_RESTRICTED, DEFAULT_DEMOGRAPHICS_CONFIG, STATES, STATE_LABELS, ageBand, ageOn, ageRefusal, ageStatus,
  dateOfBirthProblem, demographicsAskNow, demographicsPatchSchema, isCashAllowed,
} from "../src/demographics.js";

/** Noon in Lagos (11:00 UTC) on a day. */
const lagos = (day: string) => new Date(`${day}T11:00:00Z`);

describe("ageStatus", () => {
  const today = lagos("2026-12-18");

  it("a birthday today is 18 today: adult", () => {
    expect(ageStatus({ dateOfBirth: "2008-12-18" }, today)).toBe("adult");
    expect(ageOn("2008-12-18", today)).toBe(18);
  });

  it("18 tomorrow is still a minor today", () => {
    expect(ageStatus({ dateOfBirth: "2008-12-19" }, today)).toBe("minor");
  });

  it("the Lagos day decides, not UTC: 23:30 UTC on the 17th is already the 18th in Lagos", () => {
    expect(ageStatus({ dateOfBirth: "2008-12-18" }, new Date("2026-12-17T23:30:00Z"))).toBe("adult");
    expect(ageStatus({ dateOfBirth: "2008-12-18" }, new Date("2026-12-17T22:30:00Z"))).toBe("minor");
  });

  it("born this year minus 18: adult once the birthday has passed, a minor before it", () => {
    expect(ageStatus({ dateOfBirth: "2008-01-01" }, today)).toBe("adult");
    expect(ageStatus({ dateOfBirth: "2008-12-31" }, today)).toBe("minor");
  });

  it("born 29 Feb: a birthday on 1 Mar in other years", () => {
    expect(ageStatus({ dateOfBirth: "2008-02-29" }, lagos("2026-02-28"))).toBe("minor");
    expect(ageStatus({ dateOfBirth: "2008-02-29" }, lagos("2026-03-01"))).toBe("adult");
  });

  it("a birth year only: 19+ this year is adult, 18 this year needs the full date, 17 or less is a minor", () => {
    expect(ageStatus({ birthYear: 2007 }, today)).toBe("adult");
    expect(ageStatus({ birthYear: 2008 }, today)).toBe("confirm_needed");
    expect(ageStatus({ birthYear: 2009 }, today)).toBe("minor");
  });

  it("a date of birth wins over a birth year", () => {
    expect(ageStatus({ dateOfBirth: "2008-01-01", birthYear: 2008 }, today)).toBe("adult");
    expect(ageStatus({ dateOfBirth: "2010-01-01", birthYear: 1990 }, today)).toBe("minor");
  });

  it("nothing given is unknown", () => {
    expect(ageStatus({}, today)).toBe("unknown");
    expect(ageStatus({ dateOfBirth: null, birthYear: null }, today)).toBe("unknown");
  });
});

describe("isCashAllowed and the refusal codes", () => {
  it("only adults; a minor is restricted, unknown and confirm_needed are asked to confirm", () => {
    expect(isCashAllowed("adult")).toBe(true);
    for (const s of ["minor", "unknown", "confirm_needed"] as const) expect(isCashAllowed(s)).toBe(false);
    expect(ageRefusal("adult")).toBeNull();
    expect(ageRefusal("minor")).toBe(AGE_RESTRICTED);
    expect(ageRefusal("unknown")).toBe(AGE_CONFIRMATION_REQUIRED);
    expect(ageRefusal("confirm_needed")).toBe(AGE_CONFIRMATION_REQUIRED);
  });
});

describe("dateOfBirthProblem", () => {
  const today = lagos("2026-12-18");
  it("refuses the future, more than 100 years ago and dates that don't exist", () => {
    expect(dateOfBirthProblem("2026-12-18", today)).toBeNull();
    expect(dateOfBirthProblem("2026-12-19", today)).toBe("future");
    expect(dateOfBirthProblem("1926-12-18", today)).toBeNull();
    expect(dateOfBirthProblem("1926-12-17", today)).toBe("too_old");
    expect(dateOfBirthProblem("2001-02-29", today)).toBe("not_a_date");
    expect(demographicsPatchSchema.safeParse({ dateOfBirth: "2001-02-29" }).success).toBe(false);
    expect(demographicsPatchSchema.safeParse({ dateOfBirth: "18/12/2001" }).success).toBe(false);
  });
});

describe("ageBand", () => {
  const today = lagos("2026-12-18");
  it("bands by age; a birth year alone counts as the age reached this year", () => {
    expect(ageBand({ dateOfBirth: "2008-12-19" }, today)).toBe("under_18");
    expect(ageBand({ dateOfBirth: "2008-12-18" }, today)).toBe("18_24");
    expect(ageBand({ dateOfBirth: "2001-12-19" }, today)).toBe("18_24");
    expect(ageBand({ dateOfBirth: "2001-12-18" }, today)).toBe("25_34");
    expect(ageBand({ birthYear: 1981 }, today)).toBe("45_plus");
    expect(ageBand({ birthYear: 2008 }, today)).toBe("18_24");
    expect(ageBand({}, today)).toBe("unknown");
  });
});

describe("demographicsAskNow", () => {
  const cfg = DEFAULT_DEMOGRAPHICS_CONFIG;
  it("onboarding first; once more after the first finished party for those who skipped; never a third time", () => {
    expect(demographicsAskNow({ answered: false, askedCount: 0, finishedParties: 0 }, cfg)).toBe("onboarding");
    expect(demographicsAskNow({ answered: false, askedCount: 1, finishedParties: 0 }, cfg)).toBeNull();
    expect(demographicsAskNow({ answered: false, askedCount: 1, finishedParties: 1 }, cfg)).toBe("second");
    expect(demographicsAskNow({ answered: false, askedCount: 2, finishedParties: 9 }, cfg)).toBeNull();
  });
  it("never once anything is answered; the config can turn either ask off", () => {
    expect(demographicsAskNow({ answered: true, askedCount: 0, finishedParties: 5 }, cfg)).toBeNull();
    expect(demographicsAskNow({ answered: false, askedCount: 0, finishedParties: 0 }, { ...cfg, onboardingStep: false })).toBeNull();
    expect(demographicsAskNow({ answered: false, askedCount: 1, finishedParties: 5 }, { ...cfg, secondAskAfterFinishedParties: 0 })).toBeNull();
  });
});

describe("states and the package", () => {
  it("36 states, the FCT and outside Nigeria, each labelled", () => {
    expect(STATES).toHaveLength(38);
    for (const s of STATES) expect(STATE_LABELS[s]).toBeTruthy();
  });
  it("@contestly/shared/demographics resolves by its subpath; the root takes only the age rule (no schemas, for the app's startup)", async () => {
    const sub = await import("@contestly/shared/demographics");
    expect(sub.demographicsPatchSchema).toBeDefined();
    expect(sub.ageStatus).toBeTypeOf("function");
    for (const name of ["demographicsPatchSchema", "STATES", "myDemographicsSchema"]) expect(Object.keys(root)).not.toContain(name);
    for (const name of ["ageStatus", "isCashAllowed", "AGE_CONFIRMATION_REQUIRED", "AGE_RESTRICTED"]) expect(Object.keys(root)).toContain(name);
  });
});
