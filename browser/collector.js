import { chromium } from 'playwright';
import path from 'node:path';

const argv = process.argv.slice(2);
const args = {};
for (let index = 0; index < argv.length; index++) {
  if (!argv[index].startsWith('--')) continue;
  const key = argv[index].slice(2);
  const values = [];
  while (argv[index + 1] && !argv[index + 1].startsWith('--')) {
    values.push(argv[++index]);
  }
  args[key] = values.join(' ').trim();
}

const hours = Number(args.hours || 12);
const keywords = args.keywords || '';
const location = args.location || '';
const limit = Math.max(1, Number(args.limit || 25));
const pages = Math.max(1, Number(args.pages || 3));
const pageDelaySeconds = Math.max(0, Number(args.delay ?? process.env.PAGE_DELAY_SECONDS ?? 60));
const offsetDelaySeconds = Math.max(0, Number(args.offsetdelay ?? 10));
const cwd = process.cwd();
const projectRoot = path.basename(cwd).toLowerCase() === 'browser'
  ? path.resolve(cwd, '..')
  : path.resolve(cwd);
const profile = path.join(projectRoot, 'browser', 'profile');

const context = await chromium.launchPersistentContext(profile, {
  headless: process.env.HEADED !== '1',
  chromiumSandbox: false,
});

const page = await context.newPage();
const params = new URLSearchParams({
  keywords,
  location,
  f_TPR: `r${hours * 3600}`,
});
const baseUrl = args.url || `https://www.linkedin.com/jobs/search/?${params}`;

function withStart(url, start) {
  const parsed = new URL(url);
  parsed.searchParams.set('start', String(start));
  return parsed.toString();
}

function decodeHtml(value) {
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

function guestCardHtml(html) {
  return html.match(/<li\b[\s\S]*?<\/li>/gi) || [];
}

function guestJobId(href) {
  return href?.match(/\/jobs\/view\/(?:[^/?]+-)?(\d+)/)?.[1]
    || href?.match(/currentJobId=(\d+)/)?.[1]
    || null;
}

async function fetchGuestCards(context, keywords, location, start) {
  const params = new URLSearchParams({
    keywords: keywords || '',
    location: location || '',
    start: String(start),
    f_TPR: `r${hours * 3600}`,
  });
  const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params}`;
  const response = await context.request.get(url, {
    headers: {
      accept: 'text/html',
      referer: 'https://www.linkedin.com/jobs/search/',
    },
  });
  if (!response.ok()) return [];
  const html = await response.text();
  if (!html || /sign in|security verification|unusual activity/i.test(html.slice(0, 1000))) return [];

  const cards = [];
  const seen = new Set();
  for (const block of guestCardHtml(html)) {
    const hrefMatch = block.match(/href=["']([^"']*\/jobs\/view\/[^"']+)["']/i);
    const href = hrefMatch?.[1]?.replace(/&amp;/gi, '&');
    const id = guestJobId(href);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const titleMatch = block.match(/<h3[^>]*class=["'][^"']*(?:base-search-card__title|base-card__title)[^"']*["'][^>]*>([\s\S]*?)<\/h3>/i);
    const companyMatch = block.match(/<h4[^>]*class=["'][^"']*(?:base-search-card__subtitle|base-card__subtitle)[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i);
    const locationMatch = block.match(/<span[^>]*class=["'][^"']*job-search-card__location[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const timeMatch = block.match(/(?:posted\s*)?(?:now|just now|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)/i);
    const blockText = decodeHtml(block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    const reposted = /(?:^|·)\s*Reposted(?:\s+\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)?(?=\s*(?:·|$))/i.test(blockText);
    cards.push({
      id,
      title: decodeHtml(titleMatch?.[1] || ''),
      company: decodeHtml(companyMatch?.[1] || ''),
      location: decodeHtml(locationMatch?.[1] || ''),
      link: href?.startsWith('http') ? href : `https://www.linkedin.com${href}`,
      time: timeMatch?.[0] || '',
      reposted,
    });
  }
  return cards;
}

async function fetchGuestDetail(context, id) {
  for (const suffix of ['', '?trk=public_jobs_topcard-title']) {
    const url = `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}${suffix}`;
    const response = await context.request.get(url, {
      headers: { accept: 'text/html', referer: `https://www.linkedin.com/jobs/view/${id}/` },
    });
    if (!response.ok()) continue;
    const html = await response.text();
    const patterns = [
      /class=["'][^"']*(?:description__text|show-more-less-html__markup)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
      /<section[^>]*class=["'][^"']*(?:show-more-less-html|core-section-container)[^"']*["'][^>]*>([\s\S]*?)<\/section>/i,
      /"description":"((?:[^"\\]|\\.)*)"/i,
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match?.[1]) {
        const description = decodeHtml(match[1].replace(/\\"/g, '"').replace(/\\n/g, '\n'));
        if (description.length >= 80) return description;
      }
    }
  }
  const publicResponse = await context.request.get(`https://www.linkedin.com/jobs/view/${id}/`, {
    headers: { accept: 'text/html' },
  }).catch(() => null);
  if (publicResponse?.ok()) {
    const html = await publicResponse.text();
    const publicPatterns = [
      /<div[^>]*class=["'][^"']*show-more-less-html__markup[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
      /<div[^>]*class=["'][^"']*description__text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    ];
    for (const pattern of publicPatterns) {
      const match = html.match(pattern);
      if (match?.[1]) {
        const description = decodeHtml(match[1]);
        if (description.length >= 80) return description;
      }
    }
  }
  const nodeResponse = await fetch(`https://www.linkedin.com/jobs/view/${id}/`, {
    headers: {
      'user-agent': 'Mozilla/5.0',
      accept: 'text/html',
    },
  }).catch(() => null);
  if (nodeResponse?.ok) {
    const html = await nodeResponse.text();
    const markup = html.match(/<div[^>]*class=["'][^"']*show-more-less-html__markup[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    if (markup?.[1]) {
      const description = decodeHtml(markup[1]);
      if (description.length >= 80) return description;
    }
  }
  return null;
}

function hasRepostedLabel(html) {
  const text = decodeHtml(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  return /(?:^|·)\s*Reposted(?:\s+\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)?(?=\s*(?:·|$))/i.test(text);
}

async function fetchPublicReposted(context, id) {
  const response = await context.request.get(`https://www.linkedin.com/jobs/view/${id}/`, {
    headers: { accept: 'text/html' },
  }).catch(() => null);
  if (!response?.ok()) return false;
  return hasRepostedLabel(await response.text());
}

function postedAtIso(value) {
  if (!value) return null;
  const cleaned = value.replace(/\bposted\b/i, '').trim();
  if (/^now$/i.test(cleaned) || /^just now$/i.test(cleaned)) {
    return new Date().toISOString();
  }
  const absolute = new Date(cleaned);
  if (!Number.isNaN(absolute.getTime())) return absolute.toISOString();

  const relative = cleaned.toLowerCase().match(/(\d+)\s*(minute|min|hour|hr|day)s?\s*ago/);
  if (!relative) return null;
  const amount = Number(relative[1]);
  const unit = relative[2];
  const milliseconds = unit.startsWith('min')
    ? amount * 60_000
    : unit.startsWith('hour') || unit === 'hr'
      ? amount * 3_600_000
      : amount * 86_400_000;
  return new Date(Date.now() - milliseconds).toISOString();
}

function jobIdFromUrl(url) {
  if (!url) return null;
  return url.match(/currentJobId=(\d+)/)?.[1]
    || url.match(/\/jobs\/view\/(?:[^/?]+-)?(\d+)/)?.[1]
    || null;
}

async function extractCards() {
  const structured = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href*="/jobs/view"]'));
    const anchorCards = anchors.map((anchor) => {
      const href = anchor.href || '';
      const id = href.match(/\/jobs\/view\/(?:[^/?]+-)?(\d+)/)?.[1]
        || href.match(/currentJobId=(\d+)/)?.[1]
        || null;
      if (!id) return null;

      const title = (anchor.innerText || '').replace(/\u00a0/g, ' ').trim()
        || anchor.getAttribute('aria-label')?.trim()
        || '';
      let card = anchor;
      for (let depth = 0; depth < 12 && card.parentElement; depth++) {
        const candidate = card.parentElement;
        const text = (candidate.innerText || '').replace(/\u00a0/g, ' ').trim();
        if (text.length > title.length + 30 && text.length < 1800 &&
            /(?:Viewed|Be an early applicant|Posted|\b(?:now|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)\b)/i.test(text)) {
          card = candidate;
          break;
        }
        card = candidate;
      }
      const cardText = (card.innerText || '').replace(/\u00a0/g, ' ').trim();
      const lines = cardText.split('\n').map((line) => line.trim()).filter(Boolean);
      const titleIndex = lines.findIndex((line) => line.includes(title));
      const company = titleIndex >= 0
        ? (lines.slice(titleIndex + 1).find((line) =>
            line && !/^(Viewed|Selected|Posted|Promoted|Actively|Be an early applicant|Apply|Save|·)/i.test(line) &&
            !/ago|applicant|connections?|alumni|hybrid|on-site|remote/i.test(line)) || '')
        : '';
      const location = lines.slice(titleIndex + 1).find((line) =>
        /,|Remote|Hybrid|On-site/i.test(line) &&
        !/ago|applicant|connections?|alumni/i.test(line)) || '';
      const time = lines.find((line) =>
        /(?:posted\s*)?(?:now|just now|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)/i.test(line)) || '';
      return { id, title: title || (lines[titleIndex] || ''), company, location, link: href, time };
    }).filter(Boolean);

    const unique = [];
    const seenAnchors = new Set();
    for (const card of anchorCards) {
      if (!seenAnchors.has(card.id)) {
        seenAnchors.add(card.id);
        unique.push(card);
      }
    }
    if (unique.length) return unique;

    const nodes = Array.from(document.querySelectorAll(
      '[data-job-id], [data-occludable-job-id], li.jobs-search__cluster-item'
    ));
    const seen = new Set();
    return nodes.map((node) => {
      const text = (node.innerText || '').replace(/\u00a0/g, ' ').trim();
      if (!text) return null;
      let id = node.getAttribute('data-job-id')
        || node.getAttribute('data-occludable-job-id')
        || node.querySelector('[data-job-id]')?.getAttribute('data-job-id');
      if (!id) {
        const href = node.querySelector('a[href*="/jobs/view"], a[href*="currentJobId="]')?.href || '';
        id = href.match(/(?:currentJobId=|\/jobs\/view\/(?:[^/?]+-)?)(\d+)/)?.[1] || null;
      }
      if (!id || seen.has(id)) return null;
      seen.add(id);

      const titleNode = node.querySelector(
        '.job-card-list__title, .base-search-card__title, h3 a, strong a, [class*="job-card"] strong'
      );
      const title = (titleNode?.innerText || node.querySelector('strong')?.innerText || '')
        .replace(/\u00a0/g, ' ')
        .trim();
      const companyNode = node.querySelector(
        '.job-card-container__primary-description, .base-search-card__subtitle, [class*="subtitle"]'
      );
      const company = (companyNode?.innerText || '').replace(/\u00a0/g, ' ').trim();
      const locationNode = node.querySelector(
        '.job-card-container__metadata-item, .job-search-card__location, [class*="location"]'
      );
      const jobLocation = (locationNode?.innerText || '').replace(/\u00a0/g, ' ').trim();
      const link = node.querySelector('a[href*="/jobs/view"], a[href*="currentJobId="]')?.href || '';
      const timeMatch = text.match(/(?:posted\s*)?(?:now|just now|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)/i);
      return {
        id,
        title,
        company,
        location: jobLocation,
        link,
        time: timeMatch?.[0] || '',
      };
    }).filter(Boolean);
  });

  if (structured.length) return structured;

  return page.locator('span').evaluateAll((spans) =>
    spans.map((span, spanIndex) => {
      const rect = span.getBoundingClientRect();
      const text = (span.innerText || '').trim();
      if (rect.left < 100 || rect.left > 650 ||
          text.length < 3 || text.length > 180) return null;
      if (/^(Selected,|Viewed|Be an early applicant|Apply|Save|Easy Apply|Verified job|Past 24 hours|All filters)/i.test(text)) return null;
      if (/^(?:now|just now|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)$/i.test(text)) return null;
      if (/^(Home|My Network|Jobs|Messaging|Notifications|Me|For Business)$/i.test(text)) return null;

      let cardText = '';
      let ancestor = span;
      for (let depth = 0; depth < 15 && ancestor; depth++, ancestor = ancestor.parentElement) {
        const candidate = (ancestor.innerText || '').replace(/\u00a0/g, ' ').trim();
        if (candidate.includes(text) && candidate.length > text.length + 30 && candidate.length < 1800 &&
            (/Viewed|Be an early applicant|(?:posted\s*)?(?:just now|\bnow\b|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)/i.test(candidate))) {
          cardText = candidate;
          break;
        }
      }
      if (!cardText) return null;

      return {
        spanIndex,
        id: null,
        title: text,
        company: '',
        location: '',
        link: '',
        time: '',
        y: rect.top,
      };
    }).filter(Boolean)
      .filter((card, index, all) =>
        all.findIndex((candidate) =>
          candidate.title === card.title && Math.abs(candidate.y - card.y) < 30) === index)
  );
}

async function extractDetail(card) {
  const metadata = await page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\u00a0/g, ' ').trim();
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    const titleDocument = document.title.replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
    const titleParts = titleDocument.split(/\s*\|\s*/).map((part) => part.trim()).filter(Boolean);
    const title = titleParts[0] || '';
    const company = titleParts[1] || '';

    const location = lines.find((line, index) =>
      index < 25 &&
      line !== title &&
      /,/.test(line) &&
      !/^(Home|Jobs|Messaging|Notifications|Save|Apply|Full-time|About the job)/i.test(line) &&
      (line.includes(' · ') || /(India|United States|United Kingdom|Canada|Australia|Remote|Hybrid|On-site)/i.test(line))
    ) || '';

    let description = '';
    const about = Array.from(document.querySelectorAll('h2')).find((node) =>
      /^About the job$/i.test((node.innerText || '').trim())
    );
    if (about) {
      let section = about.parentElement;
      for (let index = 0; index < 5 && section; index++) {
        const sectionText = (section.innerText || '').replace(/\u00a0/g, ' ').trim();
        if (sectionText.length > 500) {
          description = sectionText;
          break;
        }
        section = section.parentElement;
      }
    }
    if (!description) {
      const aboutIndex = lines.findIndex((line) => /^About the job$/i.test(line));
      if (aboutIndex >= 0) {
        description = lines.slice(aboutIndex + 1).join('\n');
        const stop = description.search(/\n(?:Set alert for similar jobs|About the company|Interested in working with us)\b/i);
        if (stop >= 0) description = description.slice(0, stop);
      }
    }
    if (description) {
      description = description
        .replace(/^About the job\s*/i, '')
        .replace(/\n(?:Set alert for similar jobs|About the company|Interested in working with us)[\s\S]*$/i, '')
        .trim();
    }
    const timeMatch = text.match(/(?:posted\s*)?(?:just now|\bnow\b|\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)/i)?.[0] || '';
    const reposted = lines.some((line) =>
      /(?:^|·)\s*Reposted(?:\s+\d+\s*(?:minute|min|hour|hr|day)s?\s*ago)?(?=\s*(?:·|$))/i.test(line)
    );
    return { title, company, location, description, time: timeMatch, reposted };
  });

  let title = metadata.title || card.title;
  let company = card.company || metadata.company;
  let jobLocation = card.location || metadata.location;
  jobLocation = jobLocation.split(/\s*·\s*/)[0].trim();
  return {
    description: metadata.description,
    title,
    company,
    location: jobLocation,
    time: card.time || metadata.time || '',
    reposted: metadata.reposted,
  };
}

async function fetchBrowserDetail(page, id) {
  await page.goto(`https://www.linkedin.com/jobs/view/${id}/`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.locator('body').waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return page.evaluate(() => {
    const markup = document.querySelector('.show-more-less-html__markup');
    if (markup) {
      const text = (markup.innerText || '').replace(/\u00a0/g, ' ').trim();
      if (text.length >= 80) return text;
    }
    const about = Array.from(document.querySelectorAll('h2')).find((node) =>
      /^About the job$/i.test((node.innerText || '').trim())
    );
    if (!about) return '';
    let section = about.parentElement;
    for (let depth = 0; depth < 8 && section; depth++) {
      const text = (section.innerText || '').replace(/\u00a0/g, ' ').trim();
      if (text.length >= 500) {
        return text
          .replace(/^About the job\s*/i, '')
          .replace(/\n(?:Set alert for similar jobs|About the company|Interested in working with us)[\s\S]*$/i, '')
          .trim();
      }
      section = section.parentElement;
    }
    return '';
  }).catch(() => '');
}

async function fetchBrowserDescription(page, id) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const description = await fetchBrowserDetail(page, id);
    if (description) return description;
    if (attempt < 2) await sleep(offsetDelaySeconds * 1000);
  }
  return '';
}

const jobs = [];
const seen = new Set();
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

try {
  let guestWorked = false;
  for (let pageNumber = 0; pageNumber < pages && jobs.length < limit; pageNumber++) {
    const base = pageNumber * 25;
    let guestCards = [];
    for (let attempt = 1; attempt <= 5 && guestCards.length < 25; attempt++) {
      guestCards = [];
      const guestIds = new Set();
      for (const start of [base, base + 10, base + 20]) {
        for (const card of await fetchGuestCards(context, keywords, location, start)) {
          if (!guestIds.has(card.id)) {
            guestIds.add(card.id);
            guestCards.push(card);
          }
        }
        await sleep(offsetDelaySeconds * 1000);
        if (guestCards.length >= 25) break;
      }
      console.error(`Guest page ${pageNumber + 1}, attempt ${attempt}: ${guestCards.length} card(s)`);
      if (guestCards.length < 25 && attempt < 5) await sleep(pageDelaySeconds * 1000);
    }
    if (!guestCards.length) break;
    guestWorked = true;
    console.error(`Guest page ${pageNumber + 1}: ${guestCards.length} card(s) from starts ${base}, ${base + 10}, ${base + 20}; next-page delay ${pageDelaySeconds}s`);
    for (const card of guestCards.slice(0, 25)) {
      if (jobs.length >= limit || seen.has(card.id)) continue;
      let description = await fetchGuestDetail(context, card.id);
      if (!description) {
        await sleep(offsetDelaySeconds * 1000);
        description = await fetchGuestDetail(context, card.id);
      }
      if (!description) {
        description = await fetchBrowserDescription(page, card.id);
      }
      if (!description) console.error(`Missing description for ${card.id}; all detail fallbacks exhausted`);
      const publicReposted = card.reposted ? false : await fetchPublicReposted(context, card.id);
      const postedAt = postedAtIso(card.time);
      if (!args.url && postedAt && Date.now() - Date.parse(postedAt) > hours * 60 * 60 * 1000) continue;
      seen.add(card.id);
      jobs.push({
        job_id: card.id,
        title: card.title,
        job_description: description || '',
        job_url: `https://www.linkedin.com/jobs/view/${card.id}/`,
        posted_at: postedAt,
        company_name: card.company,
        location: card.location,
        reposted: card.reposted || publicReposted,
      });
    }
    if (pageNumber + 1 < pages && jobs.length < limit) await sleep(pageDelaySeconds * 1000);
  }

  if (!guestWorked) for (let pageNumber = 0; pageNumber < pages && jobs.length < limit; pageNumber++) {
    await page.goto(withStart(baseUrl, pageNumber * 25), {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await page.waitForTimeout(3500);

    let previousCount = 0;
    let unchangedRounds = 0;
    for (let scroll = 0; scroll < 12; scroll++) {
      const count = await page.locator('a[href*="/jobs/view"]').count();
      if (count >= 25) break;
      if (count > 0 && count === previousCount) {
        unchangedRounds++;
        if (unchangedRounds >= 3) break;
      } else {
        unchangedRounds = 0;
      }
      previousCount = count;
      await page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll('main, [class*="jobs-search"], [class*="scaffold-layout"]'));
        const scrollable = candidates.find((element) => element.scrollHeight > element.clientHeight + 500);
        if (scrollable) scrollable.scrollTop = scrollable.scrollHeight;
        window.scrollBy(0, window.innerHeight * 0.9);
      });
      await page.waitForFunction(
        (oldCount) => document.querySelectorAll('a[href*="/jobs/view"]').length > oldCount,
        previousCount,
        { timeout: 1800 }
      ).catch(() => {});
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(500);

    const cards = await extractCards();
    console.error(`Page ${pageNumber + 1}: extracted ${cards.length} candidate card(s), collected ${jobs.length}/${limit}`);
    for (const card of cards) {
      if (jobs.length >= limit) break;
      if (card.id && seen.has(card.id)) continue;

      if (!page.url().includes('/jobs/search') && !page.url().includes('/jobs/search-results')) {
        await page.goto(withStart(baseUrl, pageNumber * 25), {
          waitUntil: 'domcontentloaded',
          timeout: 60_000,
        });
        await page.waitForTimeout(3000);
      }

      if (Number.isInteger(card.spanIndex)) {
        const titleSpan = page.getByText(card.title, { exact: true }).first();
        await titleSpan.scrollIntoViewIfNeeded().catch(() => {});
        await titleSpan.click({ timeout: 10_000 }).catch((error) => console.error(`Card '${card.title}' click failed: ${error.message}`));
      } else {
        const cardSelector = `[data-job-id="${card.id}"], [data-occludable-job-id="${card.id}"]`;
        const cardLocator = page.locator(cardSelector).first();
        if (await cardLocator.count()) {
          await cardLocator.scrollIntoViewIfNeeded().catch(() => {});
          await cardLocator.locator('a[href*="/jobs/view"], a[href*="currentJobId="]').first()
            .click({ timeout: 10_000 })
            .catch(async () => cardLocator.click({ timeout: 10_000 }).catch(() => {}));
        } else if (card.link) {
          await page.goto(card.link, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
        }
      }
      await page.waitForFunction(
        () => /currentJobId=\d+/.test(location.search) || /\/jobs\/view\/\d+/.test(location.pathname),
        null,
        { timeout: 2500 }
      ).catch(() => {});

      const idFromDetail = jobIdFromUrl(page.url()) || card.id;
      if (!idFromDetail) {
        console.error(`Card '${card.title}' had no LinkedIn job ID (URL: ${page.url()})`);
        continue;
      }
      if (seen.has(idFromDetail)) continue;
      seen.add(idFromDetail);

      await page.goto(`https://www.linkedin.com/jobs/view/${idFromDetail}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await page.locator('body').waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
      await page.waitForTimeout(500);
      let detail = await extractDetail(card);
      if (!detail.description) {
        const browserDescription = await fetchBrowserDescription(page, idFromDetail);
        if (browserDescription) detail = { ...detail, description: browserDescription };
      }
      if (!detail.description) {
        console.error(`Missing description for ${idFromDetail}; all detail fallbacks exhausted`);
      }
      const postedAt = postedAtIso(detail.time);
      if (!args.url && postedAt && Date.now() - Date.parse(postedAt) > hours * 60 * 60 * 1000) {
        console.error(`Card '${card.title}' filtered by posted time: ${detail.time}`);
        continue;
      }

      jobs.push({
        job_id: idFromDetail,
        title: detail.title || card.title || '',
        job_description: detail.description,
        job_url: `https://www.linkedin.com/jobs/view/${idFromDetail}/`,
        posted_at: postedAt,
        company_name: detail.company || card.company || '',
        location: detail.location || card.location || '',
        reposted: detail.reposted,
      });
    }
  }
} finally {
  console.error(`Finished: collected ${jobs.length} job(s); limit=${limit}, pages=${pages}`);
  process.stdout.write(JSON.stringify(jobs));
  await context.close();
}
