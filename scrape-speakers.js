const puppeteer = require("puppeteer");
const { createObjectCsvWriter } = require("csv-writer");
const fs = require("fs");

const BASE = "https://kccncna2025.sched.com";
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123 Safari/537.36";

function absUrl(href) {
  if (!href) return "";
  if (href.startsWith("http")) return href;
  if (href.startsWith("/")) return BASE + href;
  return `${BASE}/${href}`; // "speaker/..." або "event/..."
}

async function autoScrollUntilStable(page, { maxRounds = 80, idleMs = 900 } = {}) {
  let stable = 0;
  let lastHeight = 0;

  for (let i = 0; i < maxRounds; i++) {
    const height = await page.evaluate(() => document.body.scrollHeight);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(idleMs);

    const newHeight = await page.evaluate(() => document.body.scrollHeight);

    if (newHeight === height && newHeight === lastHeight) stable++;
    else stable = 0;

    lastHeight = newHeight;
    if (stable >= 3) break;
  }
}

// ---- PROFILE SCRAPE (bio + talks) ----
async function scrapeSpeakerProfile(page, speakerPageUrl) {
  await page.goto(speakerPageUrl, { waitUntil: "domcontentloaded" });
  await sleep(250);

  // BIO
  const bio = await page
    .$eval(
      "#user-profile__social .user-profile__about-content",
      (el) => (el.textContent || "").replace(/\s+/g, " ").trim()
    )
    .catch(() => "");

  // TALKS — "My Speakers Sessions", беремо тільки прямий текст a.name (без span.vs)
  const talks = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

    const titles = Array.from(document.querySelectorAll("h3.user-profile__title"));
    const h = titles.find((x) => norm(x.textContent).toLowerCase() === "my speakers sessions");
    if (!h) return [];

    const root = h.parentElement || document;
    const links = Array.from(root.querySelectorAll("a.name[href^='event/'], a.name[href^='/event/']"));

    const out = [];
    const seen = new Set();

    for (const a of links) {
      const hrefRaw = (a.getAttribute("href") || "").trim();
      if (!hrefRaw) continue;

      const directText = Array.from(a.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent)
        .join(" ");
      const text = norm(directText);
      if (!text) continue;

      const cleanHref = hrefRaw.startsWith("/") ? hrefRaw.slice(1) : hrefRaw;

      const key = cleanHref + "||" + text;
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({ href: cleanHref, text });
    }

    return out;
  });

  return {
    bio,
    talkTitles: talks.map((t) => t.text).join(" | "),
    talkLinks: talks.map((t) => t.href).join(" | "),
  };
}

function makeCsvWriter({ path, append }) {
  return createObjectCsvWriter({
    path,
    append,
    header: [
      { id: "employer", title: "Employer" },
      { id: "title", title: "Title" },
      { id: "speaker", title: "Speaker" },
      { id: "bio", title: "Bio / description" },
      { id: "talk", title: "What talk they gave / presented at" },
      { id: "speakerPage", title: "Link to their page" },
      { id: "talkPage", title: "Link to their talk's page" },
    ],
  });
}

// ---- DIRECTORY SCRAPE (page N) ----
async function scrapeDirectoryPage(page, directoryUrl) {
  await page.goto(directoryUrl, { waitUntil: "domcontentloaded" });
  await sleep(800);

  await autoScrollUntilStable(page);

  const speakers = await page.$$eval("div.sched-person", (cards) => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

    const out = [];
    for (const c of cards) {
      const nameA = c.querySelector("h4.sched-event-details-name a");
      const avatarA = c.querySelector("a.sched-avatar");

      const speaker = norm(nameA ? nameA.textContent : "");
      const href = (avatarA?.getAttribute("href") || nameA?.getAttribute("href") || "").trim();

      const employer = norm(c.querySelector("div.sched-event-details-company")?.textContent);
      const title = norm(c.querySelector("div.sched-event-details-position")?.textContent);

      if (!speaker) continue;
      out.push({ speaker, href, employer, title });
    }
    return out;
  });

  return speakers;
}

(async () => {
  const outPath = "output.csv";

  // Ви сказали, що очистите файл — супер.
  // На всякий випадок: якщо файл існує, перший запис зробимо append=false (перезапише).
  const fileAlreadyExists = fs.existsSync(outPath);

  const browser = await puppeteer.launch({
    headless: true,
    defaultViewport: { width: 1280, height: 800 },
  });

  const dirPage = await browser.newPage();
  if (typeof dirPage.setUserAgent === "function") await dirPage.setUserAgent(UA);
  else await dirPage.setExtraHTTPHeaders({ "User-Agent": UA });

  const profilePage = await browser.newPage();
  if (typeof profilePage.setUserAgent === "function") await profilePage.setUserAgent(UA);
  else await profilePage.setExtraHTTPHeaders({ "User-Agent": UA });

  const BATCH_SIZE = 10;
  let buffer = [];
  let wroteAnyBatch = false;

  // Для уникальності між сторінками (щоб не записати дублікати)
  const seen = new Set(); // key = href || speaker name

  // Цикл по сторінках /1..N
  for (let pageNum = 1; pageNum <= 999; pageNum++) {
    const directoryUrl = `${BASE}/directory/speakers/${pageNum}`;
    console.log(`\n=== Directory page: ${directoryUrl} ===`);

    let speakers;
    try {
      speakers = await scrapeDirectoryPage(dirPage, directoryUrl);
    } catch (e) {
      console.error("Failed to load directory page:", directoryUrl, e?.message || e);
      break;
    }

    if (!speakers || speakers.length === 0) {
      console.log(`No speakers found on page ${pageNum}. Stopping.`);
      break;
    }

    // Дедуплікація відразу тут
    const newSpeakers = [];
    for (const s of speakers) {
      const key = s.href || s.speaker;
      if (seen.has(key)) continue;
      seen.add(key);
      newSpeakers.push(s);
    }

    if (newSpeakers.length === 0) {
      console.log(`No NEW speakers on page ${pageNum} (all duplicates). Stopping.`);
      break;
    }

    console.log(`Found on page: ${speakers.length}, new: ${newSpeakers.length}, total unique so far: ${seen.size}`);

    // Профілі — як і раніше, по одному, з батч-записом
    for (let i = 0; i < newSpeakers.length; i++) {
      const s = newSpeakers[i];
      const speakerPageUrl = absUrl(s.href);

      console.log(`(${seen.size - newSpeakers.length + i + 1}/${seen.size}) ${s.speaker}`);

      let bio = "";
      let talk = "";
      let talkPage = "";

      try {
        const prof = await scrapeSpeakerProfile(profilePage, speakerPageUrl);
        bio = prof.bio || "";
        talk = prof.talkTitles || "";
        talkPage = (prof.talkLinks || "")
          .split(" | ")
          .filter(Boolean)
          .map(absUrl)
          .join(" | ");
      } catch (e) {
        console.error("Profile scrape failed:", speakerPageUrl, e?.message || e);
      }

      buffer.push({
        employer: s.employer || "",
        title: s.title || "",
        speaker: s.speaker || "",
        bio,
        talk,
        speakerPage: speakerPageUrl,
        talkPage,
      });

      await sleep(200);

      const isLastOverallMaybe = false; // ми не знаємо наперед, але батчимо по розміру
      if (buffer.length >= BATCH_SIZE || isLastOverallMaybe) {
        const append = wroteAnyBatch; // перший батч перезапише/створить
        const csvWriter = makeCsvWriter({ path: outPath, append });

        await csvWriter.writeRecords(buffer);
        wroteAnyBatch = true;

        console.log(`Wrote batch: ${buffer.length} rows (append=${append})`);
        buffer = [];
      }
    }
  }

  // Дописати хвіст
  if (buffer.length) {
    const append = wroteAnyBatch;
    const csvWriter = makeCsvWriter({ path: outPath, append });
    await csvWriter.writeRecords(buffer);
    wroteAnyBatch = true;
    console.log(`Wrote final batch: ${buffer.length} rows (append=${append})`);
  }

  await browser.close();
  console.log(`Done. CSV saved: ${outPath}`);
})().catch((err) => {
  console.error("Fatal:", err);
  process.exitCode = 1;
});
