// Builds README.md (English), README.hu.md, companies/*.md and data/jobs.jsonl from the open postings on haszno.com.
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

const companies = new Map()
for (const j of jobs) {
  const name = clean(j.company) || 'No company name'
  const key = name.toLocaleLowerCase('hu')
  const entry = companies.get(key) ?? { name, jobs: [] }
  entry.jobs.push(j)
  companies.set(key, entry)
}
const sorted = [...companies.values()].sort((a, b) => hu.compare(a.name, b.name) || (a.name < b.name ? -1 : 1))
const ranked = [...sorted].sort((a, b) => b.jobs.length - a.jobs.length)

// Haszno Trust Score, 0–100: how many checkable signs say a posting is real and still open (worked out on haszno.com).
// A company's score is the mean of its open jobs.
const hasScore = (j) => Number.isFinite(j.score)
const score = (c) => { const list = c.jobs.filter(hasScore); return list.length ? Math.round(list.reduce((sum, j) => sum + j.score, 0) / list.length) : null }
const scored = jobs.some(hasScore)

const where = (j) => [clean(j.location) || (j.countries.length > 0 && j.countries.length <= 3 ? j.countries.map((code) => countryName(code)).join(', ') : ''), j.remote && !/remote|távmunka/i.test(j.location ?? '') ? 'remote' : '']
  .filter(Boolean).map(md).join(' · ')
const section = (c) => `## ${md(c.name)} (${num(c.jobs.length)})\n\n${score(c) === null ? '' : `Haszno Score: **${score(c)}**/100\n\n`}` + c.jobs.sort((a, b) => b.id - a.id)
  .map((j) => `- [${md(j.title)}](${SITE}/hu/allasok/kulso/${j.id})${where(j) ? ` – ${where(j)}` : ''}${hasScore(j) ? ` · **${j.score}**` : ''}`).join('\n') + '\n\n'

// One file per first letter, cut into parts where a letter is too long.
const letterOf = (name) => {
  const ch = name.normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]/u)?.[0]?.toLowerCase() ?? '0'
  return /[a-z]/.test(ch) ? ch : '0-9'
}
const letters = new Map()
for (const c of sorted) {
  const letter = letterOf(c.name)
  const parts = letters.get(letter) ?? [{ text: '', companies: 0 }]
  const text = section(c)
  if (parts.at(-1).text && Buffer.byteLength(parts.at(-1).text + text) > MAX_FILE) parts.push({ text: '', companies: 0 })
  parts.at(-1).text += text
  parts.at(-1).companies++
  c.file = `companies/${letter}${parts.length > 1 ? `-${parts.length}` : ''}.md`
  letters.set(letter, parts)
}
await rm('companies', { recursive: true, force: true })
await mkdir('companies', { recursive: true })
await mkdir('data', { recursive: true })
const index = []
for (const [letter, parts] of [...letters].sort(([a], [b]) => (a < b ? -1 : 1))) {
  for (const [i, part] of parts.entries()) {
    const label = letter.toUpperCase() + (parts.length > 1 ? ` (${i + 1})` : '')
    const file = `companies/${letter}${i ? `-${i + 1}` : ''}.md`
    await writeFile(file, `# Companies: ${label}\n\n[Back to the overview](../README.md) · [Search all jobs on Haszno](${SITE}/hu/allasok)\n\n${part.text.trimEnd()}\n`)
    index.push(`[${label}](${file})`)
  }
}
await writeFile('data/jobs.jsonl', jobs.sort((a, b) => a.id - b.id).map((j) => JSON.stringify({ ...j, url: `${SITE}/hu/allasok/kulso/${j.id}` })).join('\n') + '\n')

const tally = (keysOf) => {
  const m = new Map()
  for (const j of jobs) for (const k of keysOf(j)) m.set(k, (m.get(k) ?? 0) + 1)
  return [...m].sort((a, b) => b[1] - a[1])
}
// A job open to dozens of countries would inflate each of them, so only jobs tied to one country count here.
const places = tally((j) => (!j.worldwide && !j.remote && j.countries.length === 1 ? j.countries : [])).slice(0, 30)
const remote = jobs.filter((j) => j.remote).length
const TEXT = {
  en: {
    intro: 'Every open job on [Haszno](https://haszno.com), grouped by company. Updated automatically every hour.',
    other: '[Magyarul](README.hu.md)', search: 'Search all jobs on Haszno',
    totals: (f) => `${f(jobs.length)} open jobs · ${f(companies.size)} companies · ${f(remote)} remote`,
    changed: 'Last change', top: 'Companies with the most open jobs', company: 'Company', open: 'Open jobs', score: 'Haszno Score',
    scoreText: 'Haszno Score (0–100): how many checkable signs say that a job posting is real and still open: its source, age, level of detail, an identifiable employer. A company gets the average of its open jobs. It is an automatic estimate from public data, not a verdict on the employer.',
    all: 'All companies and jobs', byCountry: 'Jobs by country', country: 'Country',
    countryNote: 'On-site jobs advertised in a single country only.',
    data: 'Data', dataText: 'one job per line as JSON (title, company, location, countries, remote, sector, source, posting date, Haszno Score, link).',
    note: 'The postings belong to the employers and the original job boards. Links open the job on Haszno (in Hungarian), from where you can continue to the original posting and apply.',
  },
  hu: {
    intro: 'A [Hasznón](https://haszno.com) nyitva lévő összes állás, cégek szerint. Óránként magától frissül.',
    other: '[English](README.md)', search: 'Keresés az összes állás között a Hasznón',
    totals: (f) => `${f(jobs.length)} nyitott állás · ${f(companies.size)} cég · ${f(remote)} távmunka`,
    changed: 'Utolsó változás', top: 'Cégek a legtöbb nyitott állással', company: 'Cég', open: 'Nyitott állás', score: 'Haszno-pontszám',
    scoreText: 'Haszno-pontszám (0–100): mennyi ellenőrizhető jel szól amellett, hogy a hirdetés valódi és még nyitva van: a forrása, a kora, a részletessége, az azonosítható munkáltató. A cég a nyitott állásai átlagát kapja. Automatikus becslés nyilvános adatokból, nem ítélet a munkáltatóról.',
    all: 'Az összes cég és állás', byCountry: 'Állások országonként', country: 'Ország',
    countryNote: 'Csak a helyhez kötött, egyetlen országban meghirdetett állások.',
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
${ranked.slice(0, TOP).map((c, i) => `| ${i + 1} | [${md(c.name)}](${c.file}) | ${f(c.jobs.length)} |${scored ? ` ${score(c) ?? '–'} |` : ''}`).join('\n')}

## ${t.all}

${index.join(' · ')}

## ${t.byCountry}

${t.countryNote}

| ${t.country} | ${t.open} |
|---|--:|
${places.map(([code, n]) => `| ${md(countryName(code, lang))} | ${f(n)} |`).join('\n')}

## ${t.data}

[\`data/jobs.jsonl\`](data/jobs.jsonl): ${t.dataText}

${t.note}
`)
}
console.log(`${jobs.length} jobs, ${companies.size} companies, ${index.length} company files`)
