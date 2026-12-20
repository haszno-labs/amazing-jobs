// Builds README.md (English), README.hu.md, countries/*.md (one page per country, grouped by company) and data/jobs.jsonl from the open postings on haszno.com.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'

const SITE = 'https://haszno.com'
const API = process.env.JOBS_API ?? `${SITE}/api/shop/external-jobs/export`
const TOP = 100
const MAX_FILE = 400_000 // GitHub stops rendering Markdown at about 512 KB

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
const num = (n, lang = 'en') => n.toLocaleString(lang)
const hu = new Intl.Collator('hu', { sensitivity: 'base', numeric: true })
const regions = { en: new Intl.DisplayNames(['en'], { type: 'region' }), hu: new Intl.DisplayNames(['hu'], { type: 'region' }) }
const countryName = (code, lang = 'en') => { try { return regions[lang].of(code) ?? code } catch { return code } }

// Haszno Trust Score, 0–100: how many checkable signs say a posting is real and still open (worked out on haszno.com).
// A company's score is the mean of its open jobs.
const hasScore = (j) => Number.isFinite(j.score)
const score = (list) => { const s = list.filter(hasScore); return s.length ? Math.round(s.reduce((sum, j) => sum + j.score, 0) / s.length) : null }
const scored = jobs.some(hasScore)

const groupByCompany = (list) => {
  const m = new Map()
  for (const j of list) {
    const name = clean(j.company) || 'No company name'
    const key = name.toLocaleLowerCase('hu')
    const entry = m.get(key) ?? { key, name, jobs: [] }
    entry.jobs.push(j)
    m.set(key, entry)
  }
  return [...m.values()].sort((a, b) => hu.compare(a.name, b.name) || (a.name < b.name ? -1 : 1))
}
const companies = groupByCompany(jobs)

// Each job goes to exactly one country page: a job tied to a single country lands there (remote or not),
// everything else (several countries, worldwide, unknown) lands on the international page.
const INTL = 'international'
const known = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' })
// Real country codes only: unknown ones (NY) and groupings (EU, UN, ZZ) go to the international page.
const isCountry = (code) => { try { return /^[A-Z]{2}$/.test(code) && !['EU', 'EZ', 'UN', 'ZZ', 'QO', 'XA', 'XB'].includes(code) && known.of(code) !== undefined } catch { return false } }
const countryOf = (j) => {
  const list = Array.isArray(j.countries) ? j.countries : []
  const raw = String(list[0] ?? '').toUpperCase()
  const code = { UK: 'GB', EL: 'GR' }[raw] ?? raw // sources use the EU spellings too
  return !j.worldwide && list.length === 1 && isCountry(code) ? code : INTL
}
const label = (code, lang) => (code === INTL ? (lang === 'hu' ? 'Nemzetközi és több országos' : 'International and multi-country') : countryName(code, lang))
const slug = (code) => code.toLowerCase()

const where = (j) => [clean(j.location) || (j.countries.length > 0 && j.countries.length <= 3 ? j.countries.map((code) => countryName(code)).join(', ') : ''), j.remote && !/remote|távmunka/i.test(j.location ?? '') ? 'remote' : '']
  .filter(Boolean).map(md).join(' · ')
const section = (c) => `## ${md(c.name)} (${num(c.jobs.length)})\n\n${score(c.jobs) === null ? '' : `Haszno Score: **${score(c.jobs)}**/100\n\n`}` + [...c.jobs].sort((a, b) => b.id - a.id)
  .map((j) => `- [${md(j.title)}](${SITE}/hu/allasok/kulso/${j.id})${where(j) ? ` – ${where(j)}` : ''}${hasScore(j) ? ` · **${j.score}**` : ''}`).join('\n') + '\n\n'
const initial = (name) => {
  const ch = name.normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? '#'
  return /[A-Z]/.test(ch) ? ch : '#'
}

const byCountry = new Map()
for (const j of jobs) {
  const code = countryOf(j)
  const entry = byCountry.get(code) ?? { code, jobs: [] }
  entry.jobs.push(j)
  byCountry.set(code, entry)
}
// Hungary first, then by size; the international page last.
const countries = [...byCountry.values()].sort((a, b) =>
  (a.code === INTL) - (b.code === INTL) || (b.code === 'HU') - (a.code === 'HU') || b.jobs.length - a.jobs.length || (a.code < b.code ? -1 : 1))

await rm('companies', { recursive: true, force: true })
await rm('countries', { recursive: true, force: true })
await mkdir('countries', { recursive: true })
await mkdir('data', { recursive: true })
const fileOf = new Map() // `${code}\u0000${company key}` → file
for (const country of countries) {
  country.companies = groupByCompany(country.jobs)
  const parts = [{ text: '', from: null, to: null }]
  for (const c of country.companies) {
    const text = section(c)
    if (parts.at(-1).text && Buffer.byteLength(parts.at(-1).text + text) > MAX_FILE) parts.push({ text: '', from: null, to: null })
    const part = parts.at(-1)
    part.text += text
    part.from ??= initial(c.name)
    part.to = initial(c.name)
    fileOf.set(`${country.code}\u0000${c.key}`, `countries/${slug(country.code)}${parts.length > 1 ? `-${parts.length}` : ''}.md`)
  }
  country.files = parts.map((part, i) => ({ ...part, file: `countries/${slug(country.code)}${i ? `-${i + 1}` : ''}.md`, range: part.from === part.to ? part.from : `${part.from}–${part.to}` }))
  if (country.files.some((p, i) => i > 0 && !(country.files[i - 1].to <= p.from && p.from <= p.to && p.from !== '#'))) country.files.forEach((p, i) => { p.range = String(i + 1) })
  const title = country.code === INTL ? `${label(INTL, 'en')} – ${label(INTL, 'hu')}` : `${countryName(country.code, 'en')} – ${countryName(country.code, 'hu')}`
  for (const [i, part] of country.files.entries()) {
    const nav = country.files.length > 1 ? `\n\n${country.files.map((p, k) => (k === i ? `**${p.range}**` : `[${p.range}](${p.file.slice('countries/'.length)})`)).join(' · ')}` : ''
    await writeFile(part.file, `# ${title}\n\n${num(country.jobs.length)} open jobs · ${num(country.companies.length)} companies${score(country.jobs) === null ? '' : ` · Haszno Score ${score(country.jobs)}/100`}\n\n[Back to all countries](../README.md) · [Vissza az országokhoz](../README.hu.md) · [Search all jobs on Haszno](${SITE}/hu/allasok)${nav}\n\n${part.text.trimEnd()}\n`)
  }
}
// The overview links a company to the country page that holds most of its jobs.
const ranked = [...companies].sort((a, b) => b.jobs.length - a.jobs.length)
const mainFile = (c) => {
  const n = new Map()
  for (const j of c.jobs) n.set(countryOf(j), (n.get(countryOf(j)) ?? 0) + 1)
  const code = [...n].sort((a, b) => b[1] - a[1])[0][0]
  return fileOf.get(`${code}\u0000${c.key}`)
}
await writeFile('data/jobs.jsonl', jobs.sort((a, b) => a.id - b.id).map((j) => JSON.stringify({ ...j, url: `${SITE}/hu/allasok/kulso/${j.id}` })).join('\n') + '\n')

const remote = jobs.filter((j) => j.remote).length
const TEXT = {
  en: {
    intro: 'Every open job on [Haszno](https://haszno.com), one page per country, grouped by company. Updated automatically every hour.',
    other: '[Magyarul](README.hu.md)', search: 'Search all jobs on Haszno',
    totals: (f) => `${f(jobs.length)} open jobs · ${f(companies.length)} companies · ${f(remote)} remote`,
    changed: 'Last change', top: 'Companies with the most open jobs', company: 'Company', open: 'Open jobs', score: 'Haszno Score',
    scoreText: 'Haszno Score (0–100): how many checkable signs say that a job posting is real and still open: its source, age, level of detail, an identifiable employer. A company gets the average of its open jobs. It is an automatic estimate from public data, not a verdict on the employer.',
    byCountry: 'Jobs by country', country: 'Country', companies: 'Companies',
    countryNote: 'A job advertised in a single country is on that country\'s page, remote or not. Jobs open in several countries or worldwide are on the international page.',
    data: 'Data', dataText: 'one job per line as JSON (title, company, location, countries, remote, sector, source, posting date, Haszno Score, link).',
    note: 'The postings belong to the employers and the original job boards. Links open the job on Haszno (in Hungarian), from where you can continue to the original posting and apply.',
  },
  hu: {
    intro: 'A [Hasznón](https://haszno.com) nyitva lévő összes állás, országonként külön oldalon, cégek szerint. Óránként magától frissül.',
    other: '[English](README.md)', search: 'Keresés az összes állás között a Hasznón',
    totals: (f) => `${f(jobs.length)} nyitott állás · ${f(companies.length)} cég · ${f(remote)} távmunka`,
    changed: 'Utolsó változás', top: 'Cégek a legtöbb nyitott állással', company: 'Cég', open: 'Nyitott állás', score: 'Haszno-pontszám',
    scoreText: 'Haszno-pontszám (0–100): mennyi ellenőrizhető jel szól amellett, hogy a hirdetés valódi és még nyitva van: a forrása, a kora, a részletessége, az azonosítható munkáltató. A cég a nyitott állásai átlagát kapja. Automatikus becslés nyilvános adatokból, nem ítélet a munkáltatóról.',
    byCountry: 'Állások országonként', country: 'Ország', companies: 'Cég',
    countryNote: 'Az egyetlen országban meghirdetett állás annak az országnak az oldalán van, akár távmunka, akár nem. A több országban vagy világszerte meghirdetett állások a nemzetközi oldalon vannak.',
    data: 'Adatfájl', dataText: 'soronként egy állás JSON-ban (cím, cég, hely, országok, távmunka, szakterület, forrás, feladás ideje, Haszno-pontszám, link).',
    note: 'A hirdetések a munkáltatókéi és az eredeti állásoldalakéi. A linkek a Haszno állásoldalára visznek, onnan lehet továbbmenni az eredeti hirdetésre és jelentkezni.',
  },
}
for (const [lang, t] of Object.entries(TEXT)) {
  const f = (n) => num(n, lang)
  const now = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'hu-HU', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Budapest' }).format(new Date())
  await writeFile(lang === 'en' ? 'README.md' : 'README.hu.md', `# Amazing Jobs

${t.intro}

**[${t.search} →](${SITE}/hu/allasok)** · ${t.other}

**${t.totals(f)}**

${t.changed}: ${now} (Budapest)

## ${t.top}
${scored ? `\n${t.scoreText}\n` : ''}
| # | ${t.company} | ${t.open} |${scored ? ` ${t.score} |` : ''}
|--:|---|--:|${scored ? '--:|' : ''}
${ranked.slice(0, TOP).map((c, i) => `| ${i + 1} | [${md(c.name)}](${mainFile(c)}) | ${f(c.jobs.length)} |${scored ? ` ${score(c.jobs) ?? '–'} |` : ''}`).join('\n')}

## ${t.byCountry}

${t.countryNote}

| ${t.country} | ${t.open} | ${t.companies} |
|---|--:|--:|
${countries.map((c) => `| [${md(label(c.code, lang))}](${c.files[0].file})${c.files.length > 1 ? ` (${c.files.map((p) => `[${p.range}](${p.file})`).join(' · ')})` : ''} | ${f(c.jobs.length)} | ${f(c.companies.length)} |`).join('\n')}

## ${t.data}

[\`data/jobs.jsonl\`](data/jobs.jsonl): ${t.dataText}

${t.note}
`)
}
console.log(`${jobs.length} jobs, ${companies.length} companies, ${countries.length} country pages, ${countries.reduce((n, c) => n + c.files.length, 0)} files`)
