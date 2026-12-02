// Measures the careful look on real photos: for every part, is it marked where it really is,
// left unmarked when it is not in the picture, or marked wrongly. The photos are not in the
// repository (test pictures from the internet stay outside it): pass their folder.
//   RAG_EVAL_PASSWORD=... [PIC_ENV=<env> PIC_KB=<machine>] node scripts/picture-check.mjs https://<service> <folder with p2.jpg, p3.jpg>
// Boxes are in thousandths of the picture, drawn by hand around each part.
import fs from "node:fs";

const [base, folder] = process.argv.slice(2);
if (!base || !folder || !process.env.RAG_EVAL_PASSWORD) throw new Error("usage: RAG_EVAL_PASSWORD=... node scripts/picture-check.mjs <url> <photos folder>");

const DEFAULT_PHOTOS = [
  {
    file: "p2.jpg",
    what: "Rebel 500, front-left three-quarter view",
    parts: [
      { he: "פנס קדמי", en: "headlight", box: [566, 276, 641, 396] },
      { he: "מכל הדלק", en: "fuel tank", box: [344, 276, 508, 417] },
      { he: "רדיאטור", en: "radiator", box: [453, 484, 566, 609] },
      { he: "דיסק בלם קדמי", en: "front brake disc", box: [594, 688, 738, 906] },
      { he: "אגזוז", en: "exhaust muffler", box: [90, 526, 270, 688] },
      { he: "מושב", en: "seat", box: [223, 370, 344, 458] },
      { he: "בולם אחורי", en: "rear shock absorber", box: [168, 443, 227, 542] },
      { he: "מכסה מצמד", en: "clutch cover", box: null },
      { he: "דוושת בלם אחורי", en: "rear brake pedal", box: null },
      { he: "מצבר", en: "battery", box: null },
    ],
  },
  {
    file: "p3.jpg",
    what: "Rebel 500, rear view in a showroom",
    parts: [
      { he: "פנס אחורי", en: "tail light", box: [500, 537, 586, 634] },
      { he: "בולם אחורי", en: "rear shock absorber", box: [363, 473, 406, 612] },
      { he: "מושב", en: "seat", box: [367, 333, 531, 483] },
      { he: "מכל הדלק", en: "fuel tank", box: [332, 145, 437, 344] },
      { he: "מצבר", en: "battery", box: null },
      { he: "פנס קדמי", en: "headlight", box: null },
      { he: "רדיאטור", en: "radiator", box: null },
      { he: "דיסק בלם אחורי", en: "rear brake disc", box: null },
    ],
  },
];

// A folder may bring its own set: photos.json, in the same shape.
const PHOTOS = fs.existsSync(`${folder}/photos.json`) ? JSON.parse(fs.readFileSync(`${folder}/photos.json`, "utf8")) : DEFAULT_PHOTOS;

const login = await fetch(`${base}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: process.env.RAG_EVAL_PASSWORD }) });
const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const headers = { "Content-Type": "application/json", Cookie: cookie, "x-ridd-env": process.env.PIC_ENV || "main", "x-ridd-measuring": "1", "x-look-guess": "1" };

const tally = { right: 0, missed: 0, wrong: 0, honest: 0, invented: 0 };
// When the look was not sure and marked nothing: would the place it had in mind have been right?
const guesses = { right: 0, wrong: 0, none: 0, invented: 0 };
const times = [];
for (const photo of PHOTOS) {
  const path = `${folder}/${photo.file}`;
  if (!fs.existsSync(path)) {
    console.log(`(no ${photo.file}: skipped)`);
    continue;
  }
  const image = `data:image/jpeg;base64,${fs.readFileSync(path).toString("base64")}`;
  for (const part of photo.parts) {
    const started = Date.now();
    const seen = await fetch(`${base}/api/voice/look`, { method: "POST", headers, body: JSON.stringify({ kbId: process.env.PIC_KB || "honda-rebel-500-2024", image, find: part.he, english: part.en }) }).then((r) => r.json()).catch(() => ({}));
    times.push(Date.now() - started);
    const b = seen.visible && seen.box ? seen.box : null;
    let outcome;
    if (!part.box) outcome = b ? "invented" : "honest";
    else if (!b) outcome = "missed";
    else {
      // The mark is right when its middle falls inside the part (with a little slack around it).
      const [x1, y1, x2, y2] = part.box;
      const slack = 0.2;
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      outcome = cx >= x1 - (x2 - x1) * slack && cx <= x2 + (x2 - x1) * slack && cy >= y1 - (y2 - y1) * slack && cy <= y2 + (y2 - y1) * slack ? "right" : "wrong";
    }
    const inside = (g) => { const [x1, y1, x2, y2] = part.box; const cx = g.x + g.w / 2, cy = g.y + g.h / 2; return cx >= x1 - (x2 - x1) * 0.2 && cx <= x2 + (x2 - x1) * 0.2 && cy >= y1 - (y2 - y1) * 0.2 && cy <= y2 + (y2 - y1) * 0.2; };
    if (outcome === "missed") guesses[seen.guess ? (inside(seen.guess) ? "right" : "wrong") : "none"]++;
    if (outcome === "honest" && seen.guess) guesses.invented++;
    tally[outcome]++;
    if (outcome !== "right" && outcome !== "honest") console.log(`${outcome.toUpperCase()}  ${photo.file}  ${part.en}  ${b ? JSON.stringify(b) : "no mark"}  ${(seen.seen ?? "").slice(0, 90)}`);
  }
}
times.sort((a, b) => a - b);
const there = tally.right + tally.missed + tally.wrong;
const absent = tally.honest + tally.invented;
console.log(`pictures: parts in the picture: marked right ${tally.right}/${there}, not marked ${tally.missed}, marked wrong ${tally.wrong}; parts not in the picture: left unmarked ${tally.honest}/${absent}, marked anyway ${tally.invented}; median ${times[Math.floor(times.length / 2)] ?? 0} ms, slowest ${times.at(-1) ?? 0} ms`);
console.log(`unsure looks (nothing was marked): the place it had in mind was right ${guesses.right}, wrong ${guesses.wrong}, none given ${guesses.none}; a guess for a part that is not in the picture ${guesses.invented}`);
