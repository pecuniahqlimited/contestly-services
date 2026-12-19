/**
 * Party templates from the API's side (ADR 0020): what the builder is offered, and what a template fills in when
 * a party is made from it (its pace and cover; the questions are the host's own). The config is versioned admin
 * data (currentPartyTemplates); a party keeps its own copy of the template's name and occasion.
 */
import { currentPartyTemplates, offeredLaneNames, partyTemplatesVersion, type PartyTemplatesRow } from "@contestly/db";
import { templateCopy, templatePrefill, type HostWrittenRules, type PartyTemplate, type PartyTemplateCopy, type PartyTemplatesResponse, type PartyTemplatesVersion } from "@contestly/shared";
import { httpError } from "./httpError.js";

export const templatesVersionView = (row: PartyTemplatesRow): PartyTemplatesVersion => ({ version: row.version, config: row.config, createdAt: row.createdAt.toISOString() });

/** Samples are the dev seed's: never offered in production. */
const offerSamples = () => process.env.NODE_ENV !== "production";

/** GET /party-templates: the current version's templates, hidden ones (and samples in production) left out. */
export async function offeredTemplates(): Promise<PartyTemplatesResponse> {
  const { version, config } = await currentPartyTemplates();
  const offered = config.templates.filter((t) => !t.hidden && (offerSamples() || !t.sample));
  return { version, templates: offered.map(({ hidden: _h, sample: _s, ...t }) => t) };
}

/**
 * The template a party asked for, in the version the builder showed it. Refused if that version doesn't have it, or
 * it isn't offered (hidden, or a sample in production): only what GET /party-templates offers can make a party.
 */
async function templateAt(ref: { id: string; version: number }): Promise<PartyTemplate> {
  const row = await partyTemplatesVersion(ref.version);
  const t = row?.config.templates.find((x) => x.id === ref.id);
  if (!t || t.hidden || (t.sample && !offerSamples())) throw httpError(422, "template_not_found");
  return t;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * A create-party body with the template's pace and cover laid under it: whatever the host sent wins. Returns the
 * body (to validate as usual) and the party's copy of the template. A body with no template passes through untouched.
 */
export async function withTemplate(raw: unknown): Promise<{ body: unknown; copy: PartyTemplateCopy | null }> {
  if (!isObject(raw) || !isObject(raw.template)) return { body: raw, copy: null };
  const ref = { id: String(raw.template.id ?? ""), version: Number(raw.template.version) };
  const [t, offered] = await Promise.all([templateAt(ref), offeredLaneNames()]);
  const sent = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));
  // A lane retired since the template was saved isn't laid under the party (the host picks again).
  const prefill = templatePrefill(t);
  return { body: { ...prefill, lanes: prefill.lanes.filter((l) => offered.includes(l)), ...sent }, copy: templateCopy(t, ref.version) };
}

/** The prize rules new parties are checked against and keep a copy of. */
export const currentHostRules = async (): Promise<HostWrittenRules> => (await currentPartyTemplates()).config.rules;
