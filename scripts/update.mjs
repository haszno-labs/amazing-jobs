// Builds README.md (English), README.hu.md, countries/** (one page per country), feeds/*.xml (Atom, newest jobs)
// and data/jobs.jsonl from the open postings on haszno.com.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const SITE = 'https://haszno.com'
const RAW = 'https://raw.githubusercontent.com/haszno-labs/amazing-jobs/main'
const API = process.env.JOBS_API ?? `${SITE}/api/shop/external-jobs/export`
const TOP = 100
const MAX_FILE = 400_000 // GitHub stops rendering Markdown at about 512 KB
const DETAILED = ['HU', 'SK'] // countries that also get pages by city, sector, student work and remote work
const NEW_LIST = 40 // newest jobs shown on a country page
const FEED_SIZE = 50
const CITY_PAGE = 15 // a city with at least this many jobs gets its own page

async function page(after) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${API}?after=${after}`, { headers: { 'user-agent': 'haszno-amazing-jobs' }, signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json()
    } catch (err) {
      if (attempt === 4) throw err
      await new Promise((r) => setTimeout(r, attempt * 5_000))
    }
  }
}

const byId = new Map()
for (let after = 0; after !== null;) {
  const { jobs, next } = await page(after)
  for (const j of jobs) byId.set(j.id, j)
  if (next !== null && next <= after) throw new Error('export does not advance')
  after = next
}
const jobs = [...byId.values()]

// A broken answer must not empty the repository.
const before = (await readFile('data/jobs.jsonl', 'utf8').catch(() => '')).split('\n').filter(Boolean).length
if (jobs.length === 0 || (jobs.length < before * 0.8 && process.env.ALLOW_SHRINK !== '1')) {
  throw new Error(`only ${jobs.length} jobs, the last run had ${before}`)
}

const clean = (s) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
/** Postings are other people's text: nothing in them may act as Markdown or HTML. */
const md = (s) => clean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_[\]|~#:@]/g, '\\$&').replace(/\bwww\./gi, 'www&#46;')
const xml = (s) => clean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const num = (n, lang = 'en') => n.toLocaleString(lang)
const fold = (s) => clean(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
const slugOf = (s) => fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x'
const hu = new Intl.Collator('hu', { sensitivity: 'base', numeric: true })
const byName = (a, b) => hu.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
const regions = { en: new Intl.DisplayNames(['en'], { type: 'region' }), hu: new Intl.DisplayNames(['hu'], { type: 'region' }) }
const countryName = (code, lang = 'en') => { try { return regions[lang].of(code) ?? code } catch { return code } }
const both = (en, hu) => (en === hu ? en : `${en} – ${hu}`)
const NOW = Date.now()
const posted = (j) => { const t = Date.parse(j.postedAt); return Number.isFinite(t) ? t : 0 }
const isNew = (j) => { const t = posted(j); return t > 0 && t <= NOW + 3_600_000 && NOW - t < 86_400_000 }
const newest = (a, b) => posted(b) - posted(a) || b.id - a.id

// ---------- Countries ----------
const INTL = 'international'
const NONE = 'no-country'
const known = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' })
// Real country codes only: unknown ones (NY) and groupings (EU, UN, ZZ) go to the international page.
const isCountry = (code) => { try { return /^[A-Z]{2}$/.test(code) && !['EU', 'EZ', 'UN', 'ZZ', 'QO', 'XA', 'XB'].includes(code) && known.of(code) !== undefined } catch { return false } }
const codes = (j) => (Array.isArray(j.countries) ? j.countries : []).map((c) => { const raw = String(c).toUpperCase(); return { UK: 'GB', EL: 'GR' }[raw] ?? raw })
// Each job goes to exactly one country page: a job tied to a single country lands there (remote or not),
// several countries or worldwide → international, no country at all → its own page.
const countryOf = (j) => {
  const list = codes(j)
  if (!j.worldwide && list.length === 0) return NONE
  return !j.worldwide && list.length === 1 && isCountry(list[0]) ? list[0] : INTL
}
const label = (code, lang) => code === INTL ? (lang === 'hu' ? 'Nemzetközi, több országban vagy világszerte' : 'International, several countries or worldwide')
  : code === NONE ? (lang === 'hu' ? 'Ország nincs megadva' : 'Country not given') : countryName(code, lang)

// ---------- Company names: one entry for the spellings of the same company ----------
// Legal forms are stripped only to compare names; two different legal forms (Aman Kft. / Aman d.o.o.) stay apart.
const LEGAL = /[\s,.]+(kft|zrt|nyrt|bt|kkt|spol\.? ?s ?r\.? ?o|s\.? ?r\.? ?o|a\.? ?s|inc|ltd|llc|gmbh|ag|plc|d\.? ?o\.? ?o|sp\.? ?z ?o\.? ?o|corp|corporation|limited|b\.? ?v|s\.? ?p\.? ?a|iskolaszovetkezet|szovetkezet)\.?$/
const splitName = (name) => {
  let rest = ` ${fold(name)}`
  let suffix = ''
  for (let m; (m = rest.match(LEGAL));) { suffix ||= m[1].replace(/[^a-z]/g, '').replace(/^iskolaszovetkezet$/, 'szovetkezet'); rest = rest.slice(0, m.index) }
  return { base: rest.replace(/&/g, '').replace(/[^\p{L}\p{N}+]+/gu, '') || fold(name), suffix } // "Cognition+" is not "Cognition"
}
// Some boards split the company name and put its last word in the location ("Mads Marton Aron" + "Iskolaszovetkezet").
const ORG_WORD = /^(iskolasz[oö]vetkezet|sz[oö]vetkezet|t[aá]rsas[aá]g|services|group|people|solutions|consulting|holding|partners)$/i
const companyText = (j) => { const loc = clean(j.location); return (clean(j.company) || 'No company name') + (ORG_WORD.test(loc) ? ` ${loc.replace(/^iskolaszovetkezet$/i, 'Iskolaszövetkezet').replace(/^szovetkezet$/i, 'Szövetkezet')}` : '') }
const spellings = new Map() // base → Map(suffix → Map(name → { n, places }))
// Merging happens per spelling and country page: "Codex" in Brazil is not "Codex Zrt." in Hungary.
for (const j of jobs) {
  const name = companyText(j)
  const { base, suffix } = splitName(name)
  const bySuffix = spellings.get(base) ?? new Map()
  const names = bySuffix.get(suffix) ?? new Map()
  const entry = names.get(name) ?? { n: 0, places: new Map() } // country page → jobs
  entry.n++
  entry.places.set(countryOf(j), (entry.places.get(countryOf(j)) ?? 0) + 1)
  names.set(name, entry)
  bySuffix.set(suffix, names)
  spellings.set(base, bySuffix)
}
const nicer = ([a, n], [b, m]) => m - n || (splitName(b).suffix ? 1 : 0) - (splitName(a).suffix ? 1 : 0) ||
  (fold(b) !== b.toLowerCase()) - (fold(a) !== a.toLowerCase()) || (b !== b.toLowerCase()) - (a !== a.toLowerCase()) || b.length - a.length || byName(a, b)
const companyOf = new Map() // spelling → { key, name }
for (const [base, bySuffix] of spellings) {
  // A name without a legal form joins a legal entity of that name on a country page where it is the only one posting.
  const legalIn = new Map() // country page → legal forms posting there
  for (const [suffix, names] of bySuffix) if (suffix) for (const e of names.values()) for (const place of e.places.keys()) legalIn.set(place, new Set([...(legalIn.get(place) ?? []), suffix]))
  const classes = new Map()
  const members = new Map() // class → [{ name, place }]
  for (const [suffix, names] of bySuffix) {
    for (const [name, e] of names) {
      for (const [place, n] of e.places) {
        const cls = suffix || (legalIn.get(place)?.size === 1 ? [...legalIn.get(place)][0] : '')
        const all = classes.get(cls) ?? new Map()
        all.set(name, (all.get(name) ?? 0) + n)
        classes.set(cls, all)
        members.set(cls, [...(members.get(cls) ?? []), { name, place }])
      }
    }
  }
  for (const [cls, names] of classes) {
    const display = [...names].sort(nicer)[0][0]
    for (const { name, place } of members.get(cls)) companyOf.set(`${name}\u0000${place}`, { key: `${base}|${cls}`, name: display })
  }
}
const company = (j) => companyOf.get(`${companyText(j)}\u0000${countryOf(j)}`)

// ---------- Places: drop locations that are really part of the company name, find the city ----------
// placeOf is what a page shows (the board's own text, work arrangement included); cities are found on a normalized copy.
const placeOf = new Map()
for (const j of jobs) placeOf.set(j.id, ORG_WORD.test(clean(j.location)) ? '' : clean(j.location))
const NOT_CITY = new Set(['europe', 'global', 'emea', 'cee', 'remote', 'remote work', 'tavmunka', 'hybrid', 'anywhere', 'worldwide',
  ...[...new Set(jobs.flatMap(codes))].filter(isCountry).flatMap((c) => [fold(countryName(c, 'en')), fold(countryName(c, 'hu'))])])
// The parts of a location that can be a place name: "Dopravná 1, Košice" → Košice, "821 09 Bratislava" → Bratislava.
const placeParts = (loc, j) => loc.replace(/\s*\((hybrid|remote|on-?site)\)\s*$/i, '').split(',')
  .map((part) => part.trim().replace(/^[\d\s-]+/, '')
    .replace(/(^|\s)([ivxlc]+|\d{1,2})\.?\s*(ker\.?|ker[uü]let|district)(\s.*)?$/i, '').trim()) // "Budapest XIII. kerület" → Budapest
  .filter((part) => part && !/\d/.test(part) && !NOT_CITY.has(fold(part)) &&
    !LEGAL.test(` x ${fold(part)}`) && splitName(part).base !== splitName(companyText(j)).base) // "s.r.o.", "DATALOGIC SLOVAKIA"
const companyWords = new Map()
for (const j of jobs) for (const w of new Set(fold(companyText(j)).split(/[^\p{L}\p{N}]+/u))) if (w) companyWords.set(w, (companyWords.get(w) ?? 0) + 1)
const cityOf = new Map() // id → city name, for the detailed countries
const RESERVED = new Set(['other', 'unknown'])
const citySlug = (city) => { const s = slugOf(city); return RESERVED.has(s) ? `${s}-place` : s }
for (const code of DETAILED) {
  const list = jobs.filter((j) => countryOf(j) === code)
  const spelled = new Map() // slug → Map(spelling → n); one slug is one page, so "Bratislava - Petržalka" and "Bratislava Petržalka" are one city
  for (const j of list) {
    for (const part of placeParts(placeOf.get(j.id), j)) {
      const m = spelled.get(citySlug(part)) ?? new Map()
      m.set(part, (m.get(part) ?? 0) + 1)
      spelled.set(citySlug(part), m)
    }
  }
  const count = (key) => [...(spelled.get(key)?.values() ?? [])].reduce((a, b) => a + b, 0)
  const cities = new Map([...spelled].map(([key, m]) => [key, [...m].sort(nicer)[0][0]]))
  // The locality is usually the last part ("Fučíkova, Rajec"); an earlier part wins only when it is a far more common place
  // ("Bratislava, Ružinov").
  const own = (j) => {
    const all = placeParts(placeOf.get(j.id), j)
    const towns = all.filter((part) => !/(^|\s)(kraj|okres|megye|v[aá]rmegye|county|region)(\s|$)/i.test(part)) // "Trenčín, Trenčiansky kraj"
    const parts = (towns.length ? towns : all).map(citySlug)
    const last = parts.at(-1) ?? ''
    const best = [...parts].sort((a, b) => count(b) - count(a))[0] ?? ''
    return best && count(best) >= 5 && count(best) >= 3 * count(last) ? best : last
  }
  // A title is searched only for well-established places (3+ postings, 4+ letters) that are not mostly words of company names
  // ("People", "Szolgálat"); a title naming no such place stays without a city.
  const inTitle = [...cities.keys()].filter((key) => key.replace(/[^a-z]/g, '').length >= 4 && count(key) >= 3 &&
    count(key) > (companyWords.get(fold(cities.get(key))) ?? 0))
    .map((key) => [key, new RegExp(`(^|[^\\p{L}])${fold(cities.get(key)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'u')])
  for (const j of list) {
    const key = own(j)
    let city = key ? cities.get(key) : undefined
    if (!key && !placeOf.get(j.id)) {
      const title = fold(j.title)
      const hits = inTitle.map(([k, re]) => [k, title.search(re)]).filter(([, at]) => at >= 0).sort((a, b) => a[1] - b[1] || count(b[0]) - count(a[0]))
      if (hits.length) city = cities.get(hits[0][0])
    }
    if (city) cityOf.set(j.id, city)
    if (city && !placeOf.get(j.id)) placeOf.set(j.id, city)
  }
}

// ---------- Text ----------
// Haszno Trust Score, 0–100: how many checkable signs say a posting is real and still open (worked out on haszno.com).
// A company's score is the mean of its open jobs.
const hasScore = (j) => Number.isFinite(j.score)
const score = (list) => { const s = list.filter(hasScore); return s.length ? Math.round(s.reduce((sum, j) => sum + j.score, 0) / s.length) : null }
const scored = jobs.some(hasScore)
const where = (j) => {
  const list = codes(j)
  return [placeOf.get(j.id) || (list.length > 0 && list.length <= 3 ? list.map((code) => countryName(code)).join(', ') : ''), j.remote && !/remote|távmunka/i.test(placeOf.get(j.id)) ? 'remote' : '']
    .filter(Boolean).map(md).join(' · ')
}
const line = (j, withCompany = false) => `- [${md(j.title)}](${SITE}/hu/allasok/kulso/${j.id})${withCompany ? ` – ${md(company(j).name)}` : ''}${where(j) ? ` – ${where(j)}` : ''}${hasScore(j) ? ` · **${j.score}**` : ''}${isNew(j) ? ' · 🆕' : ''}`
const groupByCompany = (list) => {
  const m = new Map()
  for (const j of list) {
    const c = company(j)
    const entry = m.get(c.key) ?? { key: c.key, name: c.name, jobs: [] }
    entry.jobs.push(j)
    m.set(c.key, entry)
  }
  return [...m.values()].sort((a, b) => byName(a.name, b.name))
}
const companySection = (c) => `## ${md(c.name)} (${num(c.jobs.length)})\n\n${score(c.jobs) === null ? '' : `Haszno Score: **${score(c.jobs)}**/100\n\n`}` +
  [...c.jobs].sort((a, b) => b.id - a.id).map((j) => line(j)).join('\n') + '\n\n'
const initial = (name) => {
  const ch = name.normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? '#'
  return /[A-Z]/.test(ch) ? ch : '#'
}
const totalsLine = (list, companies) => `${num(list.length)} open jobs · ${num(companies)} companies${score(list) === null ? '' : ` · Haszno Score ${score(list)}/100`}${list.some(isNew) ? ` · 🆕 ${num(list.filter(isNew).length)} new in 24 h` : ''}`
const newSection = (list, more = 'marked 🆕 in the company list (all parts)') => {
  const fresh = list.filter(isNew).sort(newest)
  if (!fresh.length) return ''
  return `## 🆕 New in the last 24 hours · Új az elmúlt 24 órában (${num(fresh.length)})\n\n${fresh.slice(0, NEW_LIST).map((j) => line(j, true)).join('\n')}${fresh.length > NEW_LIST ? `\n- … ${num(fresh.length - NEW_LIST)} more, ${more}` : ''}\n\n`
}

// ---------- Writing ----------
const written = []
async function put(file, text) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
  written.push(file)
}
/**
 * Writes sections into base.md, base-2.md, … (each under MAX_FILE) with a part navigation; returns the parts.
 * A section is { text, initial?, key? }; `fileOf` receives the file of every keyed section.
 */
async function book(base, { title, head = '', sections, fileOf, top = '' }) {
  const depth = base.split('/').length - 1
  const up = '../'.repeat(depth)
  const parts = [{ text: top, sections: [] }]
  for (const s of sections) {
    if (parts.at(-1).sections.length && Buffer.byteLength(parts.at(-1).text + s.text) > MAX_FILE) parts.push({ text: '', sections: [] })
    parts.at(-1).text += s.text
    parts.at(-1).sections.push(s)
  }
  const files = parts.map((p, i) => {
    const from = p.sections[0]?.initial
    const to = p.sections.at(-1)?.initial
    return { ...p, file: `${base}${i ? `-${i + 1}` : ''}.md`, range: from && to ? (from === to ? from : `${from}–${to}`) : String(i + 1) }
  })
  const seq = sections.map((x) => x.initial)
  if (seq.some((x, k) => !x || (k > 0 && seq[k - 1] > x))) files.forEach((p, i) => { p.range = String(i + 1) }) // letters out of order: number the parts
  for (const [i, part] of files.entries()) {
    for (const s of part.sections) if (s.key !== undefined) fileOf?.set(s.key, part.file)
    const nav = files.length > 1 ? `\n\n${files.map((p, k) => (k === i ? `**${p.range}**` : `[${p.range}](${p.file.split('/').pop()})`)).join(' · ')}` : ''
    await put(part.file, `# ${title}\n\n${head}[All countries](${up}README.md) · [Összes ország](${up}README.hu.md) · [Search on Haszno](${SITE}/hu/allasok)${nav}\n\n${part.text.trimEnd() || '_No open jobs right now. Most nincs nyitott állás._'}\n`)
  }
  return files
}
const companyBook = (base, title, head, list, fileOf, top = '') => {
  const companies = groupByCompany(list)
  return book(base, { title, head, top, fileOf, sections: companies.map((c) => ({ text: companySection(c), initial: initial(c.name), key: c.key })) })
}

const SECTORS = {
  adminisztracio: ['Administration', 'Adminisztráció'], ai: ['AI', 'MI'], egeszsegugy: ['Healthcare', 'Egészségügy'], egyeb: ['Other', 'Egyéb'],
  epitoipar: ['Construction', 'Építőipar'], ertekesites: ['Sales', 'Értékesítés'], forditas: ['Translation', 'Fordítás'], gyartas: ['Manufacturing', 'Gyártás'],
  it: ['IT', 'IT'], jog: ['Legal', 'Jog'], logisztika: ['Logistics', 'Logisztika'], marketing: ['Marketing', 'Marketing'], menedzsment: ['Management', 'Menedzsment'],
  mernok: ['Engineering', 'Mérnöki munka'], mezogazdasag: ['Agriculture', 'Mezőgazdaság'], oktatas: ['Education', 'Oktatás'], penzugy: ['Finance', 'Pénzügy'],
  szepsegipar: ['Beauty', 'Szépségipar'], takaritas: ['Cleaning', 'Takarítás'], ugyfelszolgalat: ['Customer service', 'Ügyfélszolgálat'], vendeglatas: ['Hospitality', 'Vendéglátás'],
}
const sectorName = (code) => both(...(SECTORS[code] ?? [code || 'Other', code || 'Egyéb']))
const isStudent = (j) => j.employment === 'alkalmi' || (/diakmunka|werkstudent|iskolaszovetkezet|diak\W*szovetkezet|(^|[^\p{L}])brigad(a|y|nik|nici)?($|[^\p{L}])/iu.test(fold(`${j.title} ${companyText(j)}`)) ||
  /študent/i.test(`${j.title} ${companyText(j)}`) ||
  /\bstudent\b(?!\s+(success|affairs|services|experience|support|engagement|loans?|recruit\w*|enrol\w*|admissions?)\b)/i.test(j.title))

// ---------- Pages ----------
await rm('companies', { recursive: true, force: true })
await rm('countries', { recursive: true, force: true })
const oldFeeds = new Map()
for (const f of await readdir('feeds').catch(() => [])) if (f.endsWith('.xml')) oldFeeds.set(f.slice(0, -4), await readFile(`feeds/${f}`, 'utf8'))
await rm('feeds', { recursive: true, force: true })
await mkdir('data', { recursive: true })

const byCountry = new Map()
for (const j of jobs) {
  const code = countryOf(j)
  const entry = byCountry.get(code) ?? { code, jobs: [] }
  entry.jobs.push(j)
  byCountry.set(code, entry)
}
const rank = (c) => (c.code === 'HU' ? 0 : c.code === 'SK' ? 1 : c.code === INTL ? 3 : c.code === NONE ? 4 : 2)
const countries = [...byCountry.values()].sort((a, b) => rank(a) - rank(b) || b.jobs.length - a.jobs.length || (a.code < b.code ? -1 : 1))
const fileOf = new Map() // `${code}\u0000${company key}` → file

for (const country of countries) {
  const { code } = country
  const slug = code.toLowerCase()
  const title = code === INTL || code === NONE ? both(label(code, 'en'), label(code, 'hu')) : both(countryName(code, 'en'), countryName(code, 'hu'))
  country.companies = groupByCompany(country.jobs).length
  country.fresh = country.jobs.filter(isNew).length
  const keyed = new Map()
  if (!DETAILED.includes(code)) {
    country.files = await companyBook(`countries/${slug}`, title, `${totalsLine(country.jobs, country.companies)}\n\n`, country.jobs, keyed, newSection(country.jobs))
    for (const [key, file] of keyed) fileOf.set(`${code}\u0000${key}`, file)
    continue
  }

  // Detailed country: an overview page plus pages by company, city, sector, student work and remote work open from here.
  const dir = `countries/${slug}`
  const head = (what) => `${both(...what)} · ${title}\n\n`
  const companyFiles = await companyBook(`${dir}/companies`, `${title}: companies · cégek`, head(['All jobs by company', 'Minden állás cégek szerint']), country.jobs, keyed)
  for (const [key, file] of keyed) fileOf.set(`${code}\u0000${key}`, file)

  const cityGroups = new Map()
  for (const j of country.jobs) { const c = cityOf.get(j.id) ?? ''; cityGroups.set(c, [...(cityGroups.get(c) ?? []), j]) }
  const cityRows = []
  const smaller = []
  for (const [city, list] of [...cityGroups].sort((a, b) => b[1].length - a[1].length || byName(a[0], b[0]))) {
    if (!city) continue
    if (list.length >= CITY_PAGE) {
      const files = await companyBook(`${dir}/city-${citySlug(city)}`, `${md(city)} · ${title}`, `${totalsLine(list, groupByCompany(list).length)}\n\n`, list, null, newSection(list))
      cityRows.push({ name: md(city), n: list.length, fresh: list.filter(isNew).length, file: files[0].file })
    } else smaller.push([city, list])
  }
  const smallList = smaller.flatMap(([, list]) => list)
  if (smallList.length) {
    const files = await book(`${dir}/city-other`, { title: `${both('Other places', 'Többi település')} · ${title}`, head: `${num(smallList.length)} open jobs\n\n`,
      sections: smaller.sort((a, b) => byName(a[0], b[0])).map(([city, list]) => ({ initial: initial(city), text: `## ${md(city)} (${num(list.length)})\n\n${list.sort(newest).map((j) => line(j, true)).join('\n')}\n\n` })) })
    cityRows.push({ name: both('Other places', 'Többi település'), n: smallList.length, fresh: smallList.filter(isNew).length, file: files[0].file })
  }
  const noCity = cityGroups.get('') ?? []
  if (noCity.length) {
    const files = await companyBook(`${dir}/city-unknown`, `${both('Place not given', 'Hely nincs megadva')} · ${title}`, '', noCity, null)
    cityRows.push({ name: both('Place not given', 'Hely nincs megadva'), n: noCity.length, fresh: noCity.filter(isNew).length, file: files[0].file })
  }

  const sectorRows = []
  const bySector = new Map()
  for (const j of country.jobs) { const s = SECTORS[j.sector] ? j.sector : 'egyeb'; bySector.set(s, [...(bySector.get(s) ?? []), j]) }
  for (const [sector, list] of [...bySector].sort((a, b) => b[1].length - a[1].length)) {
    const files = await companyBook(`${dir}/sector-${sector}`, `${sectorName(sector)} · ${title}`, `${totalsLine(list, groupByCompany(list).length)}\n\n`, list, null, newSection(list))
    sectorRows.push({ name: sectorName(sector), n: list.length, fresh: list.filter(isNew).length, file: files[0].file })
  }
  const students = country.jobs.filter(isStudent)
  country.links = { city: true }
  if (students.length) {
    const files = await companyBook(`${dir}/student`, `${both('Student and casual work', 'Diákmunka, alkalmi munka')} · ${title}`, `${totalsLine(students, groupByCompany(students).length)}\n\n`, students, null, newSection(students))
    sectorRows.unshift({ name: `**${both('Student and casual work', 'Diákmunka, alkalmi munka')}**`, n: students.length, fresh: students.filter(isNew).length, file: files[0].file })
    country.links.student = files[0].file
  }
  const remote = jobs.filter((j) => countryOf(j) === INTL && j.remote && !j.worldwide && codes(j).includes(code))
  let remoteFile = null
  if (remote.length) {
    const files = await companyBook(`${dir}/remote`, `${both('Remote work open from here', 'Innen is végezhető távmunka')} · ${title}`,
      `${totalsLine(remote, groupByCompany(remote).length)}\n\n${both('Remote jobs advertised in several countries, this one included.', 'Több országban meghirdetett távmunkák, amelyekben ez az ország is szerepel.')} ${both('Worldwide remote jobs are on the international page.', 'A világszerte végezhetők a nemzetközi oldalon vannak.')}\n\n`, remote, null, newSection(remote))
    remoteFile = files[0].file
    country.links.remote = remoteFile
  }
  country.remote = remote.length

  const rel = (file) => file.slice('countries/'.length)
  const table = (rows) => `| | Jobs · Állás | 🆕 24 h |\n|---|--:|--:|\n${rows.map((r) => `| [${r.name}](${rel(r.file)}) | ${num(r.n)} | ${r.fresh ? num(r.fresh) : ''} |`).join('\n')}`
  const overview = `# ${title}

${totalsLine(country.jobs, country.companies)}

[All countries](../README.md) · [Összes ország](../README.hu.md) · [Search on Haszno](${SITE}/hu/allasok) · [Atom feed](${RAW}/feeds/${slug}.xml)

- [${both('All jobs by company (A–Z)', 'Minden állás cégek szerint (A–Z)')}](${rel(companyFiles[0].file)})${companyFiles.length > 1 ? ` (${companyFiles.map((p) => `[${p.range}](${rel(p.file)})`).join(' · ')})` : ''}
${remoteFile ? `- [${both('Remote work open from here', 'Innen is végezhető távmunka')}](${rel(remoteFile)}) (${num(remote.length)})\n` : ''}
## ${both('By city', 'Települések szerint')}

${table(cityRows)}

## ${both('By sector', 'Szakterület szerint')}

${table(sectorRows)}

${newSection(country.jobs, `marked 🆕 in [the company list](${rel(companyFiles[0].file)})`).trimEnd()}
`
  await put(`countries/${slug}.md`, overview)
  country.files = [{ file: `countries/${slug}.md`, range: '' }]
}

// ---------- Feeds: the newest jobs, one Atom file per country and one for everything ----------
// A feed's <updated> moves only when its entries change, and an entry's <updated> only when that entry changes,
// so readers see real revisions and quiet hours make no commit. A feed whose last job closed stays, empty.
const UPDATED = /<updated>[^<]*<\/updated>/
const feed = async (name, title, list) => {
  const old = oldFeeds.get(name) ?? ''
  const before = new Map([...old.matchAll(/<entry>[\s\S]*?<\/entry>/g)].map(([e]) => [e.match(/<id>([^<]*)<\/id>/)?.[1], e]))
  const stamp = new Date(NOW).toISOString()
  const entries = [...list].sort(newest).slice(0, FEED_SIZE).map((j) => {
    const at = new Date(posted(j) || 0).toISOString()
    const entry = (updated) => `<entry>
    <title>${xml(`${j.title} – ${company(j).name}`)}</title>
    <id>${SITE}/hu/allasok/kulso/${j.id}</id>
    <link href="${SITE}/hu/allasok/kulso/${j.id}"/>
    <published>${at}</published>
    <updated>${updated}</updated>
    <summary>${xml([placeOf.get(j.id), j.remote ? 'remote' : '', hasScore(j) ? `Haszno Score ${j.score}/100` : ''].filter(Boolean).join(' · '))}</summary>
  </entry>`
    const prev = before.get(`${SITE}/hu/allasok/kulso/${j.id}`)
    if (prev && prev.replace(UPDATED, '') === entry('').replace(UPDATED, '')) return prev
    return entry(prev ? stamp : at)
  })
  const body = (updated) => `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${xml(`Amazing Jobs – ${title}`)}</title>
  <id>${RAW}/feeds/${name}.xml</id>
  <link rel="self" href="${RAW}/feeds/${name}.xml"/>
  <link href="https://github.com/haszno-labs/amazing-jobs"/>
  <author><name>Haszno</name><uri>${SITE}</uri></author>
  <updated>${updated}</updated>
${entries.map((e) => `  ${e}`).join('\n')}
</feed>
`
  const same = old && old.replace(UPDATED, '') === body('').replace(UPDATED, '')
  await put(`feeds/${name}.xml`, same ? old : body(stamp))
}
await feed('all', 'all countries', jobs)
for (const c of countries) await feed(c.code.toLowerCase(), label(c.code, 'en'), c.jobs)
for (const name of oldFeeds.keys()) {
  if (written.includes(`feeds/${name}.xml`)) continue
  const code = name === INTL ? INTL : name === NONE ? NONE : name.toUpperCase()
  await feed(name, label(code, 'en'), [])
}

await writeFile('data/jobs.jsonl', jobs.sort((a, b) => a.id - b.id).map((j) => JSON.stringify({ ...j, url: `${SITE}/hu/allasok/kulso/${j.id}` })).join('\n') + '\n')

// ---------- README ----------
const allCompanies = groupByCompany(jobs)
const ranked = [...allCompanies].sort((a, b) => b.jobs.length - a.jobs.length || byName(a.name, b.name))
const mainFile = (c) => {
  const n = new Map()
  for (const j of c.jobs) n.set(countryOf(j), (n.get(countryOf(j)) ?? 0) + 1)
  const code = [...n].sort((a, b) => b[1] - a[1])[0][0]
  return fileOf.get(`${code}\u0000${c.key}`)
}
const remoteCount = jobs.filter((j) => j.remote).length
const freshCount = jobs.filter(isNew).length
const TEXT = {
  en: {
    intro: 'Every open job on [Haszno](https://haszno.com), one page per country, grouped by company. Updated automatically every hour.',
    other: '[Magyarul](README.hu.md)', search: 'Search all jobs on Haszno',
    totals: (f) => `${f(jobs.length)} open jobs · ${f(allCompanies.length)} companies · ${f(remoteCount)} remote · 🆕 ${f(freshCount)} new in 24 h`,
    quick: { overview: 'overview', city: 'by city', student: 'student work', remote: 'remote work open from here' },
    changed: 'Last change', top: 'Companies with the most open jobs', company: 'Company', open: 'Open jobs', score: 'Haszno Score', fresh: '🆕 24 h', feed: 'Feed',
    scoreText: 'Haszno Score (0–100): how many checkable signs say that a job posting is real and still open: its source, age, level of detail, an identifiable employer. A company gets the average of its open jobs. It is an automatic estimate from public data, not a verdict on the employer.',
    byCountry: 'Jobs by country', country: 'Country', companies: 'Companies',
    countryNote: 'A job advertised in a single country is on that country\'s page, remote or not. Hungary and Slovakia also have pages by city, sector, student work and the remote jobs open from there. 🆕 = posted in the last 24 hours. Each country has an Atom feed of its 50 newest jobs.',
    data: 'Data', dataText: 'one job per line as JSON (title, company, location, countries, remote, sector, source, posting date, Haszno Score, link).',
    note: 'The postings belong to the employers and the original job boards. Links open the job on Haszno (in Hungarian), from where you can continue to the original posting and apply. Different spellings of a company name are shown as one company.',
  },
  hu: {
    intro: 'A [Hasznón](https://haszno.com) nyitva lévő összes állás, országonként külön oldalon, cégek szerint. Óránként magától frissül.',
    other: '[English](README.md)', search: 'Keresés az összes állás között a Hasznón',
    totals: (f) => `${f(jobs.length)} nyitott állás · ${f(allCompanies.length)} cég · ${f(remoteCount)} távmunka · 🆕 ${f(freshCount)} új az elmúlt 24 órában`,
    quick: { overview: 'áttekintés', city: 'települések', student: 'diákmunka', remote: 'innen is végezhető távmunka' },
    changed: 'Utolsó változás', top: 'Cégek a legtöbb nyitott állással', company: 'Cég', open: 'Nyitott állás', score: 'Haszno-pontszám', fresh: '🆕 24 óra', feed: 'Hírcsatorna',
    scoreText: 'Haszno-pontszám (0–100): mennyi ellenőrizhető jel szól amellett, hogy a hirdetés valódi és még nyitva van: a forrása, a kora, a részletessége, az azonosítható munkáltató. A cég a nyitott állásai átlagát kapja. Automatikus becslés nyilvános adatokból, nem ítélet a munkáltatóról.',
    byCountry: 'Állások országonként', country: 'Ország', companies: 'Cég',
    countryNote: 'Az egyetlen országban meghirdetett állás annak az országnak az oldalán van, akár távmunka, akár nem. Magyarországnak és Szlovákiának településenkénti, szakterületenkénti, diákmunka- és innen is végezhető távmunka-oldala is van. 🆕 = az elmúlt 24 órában feladva. Minden országnak van Atom-hírcsatornája az 50 legújabb állással.',
    data: 'Adatfájl', dataText: 'soronként egy állás JSON-ban (cím, cég, hely, országok, távmunka, szakterület, forrás, feladás ideje, Haszno-pontszám, link).',
    note: 'A hirdetések a munkáltatókéi és az eredeti állásoldalakéi. A linkek a Haszno állásoldalára visznek, onnan lehet továbbmenni az eredeti hirdetésre és jelentkezni. Egy cégnév különböző írásmódjai egy cégként jelennek meg.',
  },
}
// Shortcuts to the detailed country pages, only to the pages this run wrote.
const quick = (t, lang) => countries.filter((c) => c.links).map((c) => `**${md(countryName(c.code, lang))}:** ${[
  `[${t.quick.overview}](countries/${c.code.toLowerCase()}.md)`,
  `[${t.quick.city}](countries/${c.code.toLowerCase()}.md#by-city--települések-szerint)`,
  c.links.student && `[${t.quick.student}](${c.links.student})`,
  c.links.remote && `[${t.quick.remote}](${c.links.remote}) (${num(c.remote, lang)})`,
].filter(Boolean).join(' · ')}`).join('  \n')
for (const [lang, t] of Object.entries(TEXT)) {
  const f = (n) => num(n, lang)
  const now = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'hu-HU', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Budapest' }).format(new Date(NOW))
  await writeFile(lang === 'en' ? 'README.md' : 'README.hu.md', `# Amazing Jobs

${t.intro}

**[${t.search} →](${SITE}/hu/allasok)** · ${t.other}

**${t.totals(f)}**

${t.changed}: ${now} (Budapest)
${quick(t, lang) ? `\n${quick(t, lang)}\n` : ''}
## ${t.byCountry}

${t.countryNote}

| ${t.country} | ${t.open} | ${t.fresh} | ${t.companies} | ${t.feed} |
|---|--:|--:|--:|---|
${countries.map((c) => `| [${md(label(c.code, lang))}](${c.files[0].file})${c.files.length > 1 ? ` (${c.files.map((p) => `[${p.range}](${p.file})`).join(' · ')})` : ''} | ${f(c.jobs.length)} | ${c.fresh ? f(c.fresh) : ''} | ${f(c.companies)} | [Atom](${RAW}/feeds/${c.code.toLowerCase()}.xml) |`).join('\n')}
| **${lang === 'hu' ? 'Összesen' : 'Total'}** | **${f(jobs.length)}** | **${f(freshCount)}** | **${f(allCompanies.length)}** | [Atom](${RAW}/feeds/all.xml) |

## ${t.top}
${scored ? `\n${t.scoreText}\n` : ''}
| # | ${t.company} | ${t.open} |${scored ? ` ${t.score} |` : ''}
|--:|---|--:|${scored ? '--:|' : ''}
${ranked.slice(0, TOP).map((c, i) => `| ${i + 1} | [${md(c.name)}](${mainFile(c)}) | ${f(c.jobs.length)} |${scored ? ` ${score(c.jobs) ?? '–'} |` : ''}`).join('\n')}

## ${t.data}

[\`data/jobs.jsonl\`](data/jobs.jsonl): ${t.dataText}

${t.note}
`)
}
console.log(`${jobs.length} jobs, ${allCompanies.length} companies (${companyOf.size} spellings), ${countries.length} countries, ${written.length} files`)
