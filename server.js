// server.js
const express = require("express");
const cors = require("cors");
const path = require("path");
const axios = require("axios");

const app = express();

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

// ---------- Constants ----------
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SLOTS = ["9-10", "10-11", "11-12", "12-1", "1-2", "2-3", "3-4"];
const LUNCH = "1-2";

// === YOUR OPENROUTER API KEY (REQUIRED) ===
const OPENROUTER_API_KEY = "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"; // CHANGE THIS!

// === STRICT API KEY CHECK – WILL CRASH IF INVALID ===
if (!OPENROUTER_API_KEY || !OPENROUTER_API_KEY.startsWith("sk-or-v1-") || OPENROUTER_API_KEY.includes("YOUR-REAL-KEY")) {
  console.error("\n");
  console.error("ERROR: API KEY MISSING OR INVALID!");
  console.error("   You must replace:");
  console.error('   const OPENROUTER_API_KEY = "sk-or-v1-YOUR-REAL-KEY-HERE";');
  console.error("   with your real key from https://openrouter.ai/keys");
  console.error("\n   Server will NOT start until fixed.\n");
  process.exit(1);
}
// === END OF KEY CHECK ===

// ---------- Helpers ----------
function parseCsvConstraints(csvText) {
  const lines = csvText.trim().split("\n");
  const constraints = [];

  lines.slice(1).forEach(l => {
    const parts = l.split(",").map(s => s.replace(/^"|"$/g, "").trim());
    const [subject, teacher, location, prefSlotsRaw, maxPerDayStr] = parts;
    if (!subject || !teacher || !location) return;

    const maxPerDay = parseInt(maxPerDayStr) || 1;
    const prefSlots = (prefSlotsRaw || "")
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);

    const parsed = prefSlots.map(p => {
      const m = p.match(/^(Mon|Tue|Wed|Thu|Fri|Sat).*?\((\d+-\d+)\)/i);
      if (!m) return null;
      const dayShort = m[1].slice(0, 3).toLowerCase();
      const slot = m[2];
      const dayMap = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday" };
      const day = dayMap[dayShort];
      return day && SLOTS.includes(slot) ? { day, slot } : null;
    }).filter(Boolean);

    constraints.push({ subject, teacher, location, prefSlots: parsed, maxPerDay });
  });

  return constraints;
}

function enforcePreferredSlots(csvText, constraints) {
  const lines = csvText.trim().split("\n");
  const headerLine = lines[0];
  const slotIdx = headerLine.split(",").slice(1).map((h, i) => ({ slot: h.trim(), idx: i + 1 }));

  constraints.forEach(c => {
    c.prefSlots.forEach(p => {
      const rowIdx = lines.findIndex(l => l.startsWith(p.day + ","));
      const colInfo = slotIdx.find(s => s.slot === p.slot);
      if (rowIdx > 0 && colInfo) {
        const expected = `${c.subject} (${c.teacher} @ ${c.location})`;
        const parts = lines[rowIdx].split(",");
        parts[colInfo.idx] = expected;
        lines[rowIdx] = parts.join(",");
      }
    });
  });

  return lines.join("\n");
}

function buildFallbackCsv(constraints, roomList) {
  const map = {};
  DAYS.forEach(d => SLOTS.forEach(s => (map[`${d}|${s}`] = "")));

  const teacherDayCount = {};
  const subjectDayCount = {};
  const roomSlotUsed = {};

  // Place preferred
  constraints.forEach(c => {
    c.prefSlots.forEach(p => {
      const key = `${p.day}|${p.slot}`;
      map[key] = `${c.subject} (${c.teacher} @ ${c.location})`;
      teacherDayCount[`${c.teacher}|${p.day}`] = (teacherDayCount[`${c.teacher}|${p.day}`] || 0) + 1;
      subjectDayCount[`${c.subject}|${p.day}`] = (subjectDayCount[`${c.subject}|${p.day}`] || 0) + 1;
      roomSlotUsed[`${c.location}|${key}`] = true;
    });
  });

  // Fill non-preferred
  const toPlace = constraints.filter(c => c.prefSlots.length === 0);
  const rooms = roomList.split(",").map(r => r.trim()).filter(Boolean);

  toPlace.forEach(c => {
    let placed = false;
    for (const day of DAYS) {
      if ((subjectDayCount[`${c.subject}|${day}`] || 0) >= c.maxPerDay) continue;
      if ((teacherDayCount[`${c.teacher}|${day}`] || 0) >= c.maxPerDay) continue;
      for (const slot of SLOTS) {
        if (slot === LUNCH) continue;
        const key = `${day}|${slot}`;
        if (map[key]) continue;
        if (roomSlotUsed[`${c.location}|${key}`]) continue;
        map[key] = `${c.subject} (${c.teacher} @ ${c.location})`;
        teacherDayCount[`${c.teacher}|${day}`] = (teacherDayCount[`${c.teacher}|${day}`] || 0) + 1;
        subjectDayCount[`${c.subject}|${day}`] = (subjectDayCount[`${c.subject}|${day}`] || 0) + 1;
        roomSlotUsed[`${c.location}|${key}`] = true;
        placed = true;
        break;
      }
      if (placed) break;
    }
  });

  // Build CSV
  const lines = ["Day," + SLOTS.join(",")];
  DAYS.forEach(d => {
    const row = [d];
    SLOTS.forEach(s => {
      if (s === LUNCH) row.push("LUNCH");
      else row.push(map[`${d}|${s}`] || "");
    });
    lines.push(row.join(","));
  });
  return lines.join("\n");
}

function computeFreeRooms(csvText, roomList, constraints) {
  const rooms = roomList.split(",").map(r => r.trim()).filter(Boolean);
  const used = new Set();

  // From generated timetable
  csvText.split("\n").slice(1).forEach(line => {
    const cols = line.split(",");
    const day = cols[0].trim();
    if (!DAYS.includes(day)) return;
    cols.slice(1).forEach((cell, i) => {
      const slot = SLOTS[i];
      if (slot === LUNCH) return;
      const m = cell.match(/@ ([^)]+)/);
      if (m) used.add(`${day}|${slot}|${m[1].trim()}`);
    });
  });

  // From preferred constraints
  constraints.forEach(c => {
    c.prefSlots.forEach(p => {
      used.add(`${p.day}|${p.slot}|${c.location}`);
    });
  });

  const free = {};
  DAYS.forEach(day => {
    SLOTS.forEach(slot => {
      if (slot === LUNCH) return;
      const key = `${day}|${slot}`;
      const occupied = [...used]
        .filter(u => u.startsWith(key + "|"))
        .map(u => u.split("|")[2]);
      const available = rooms.filter(r => !occupied.includes(r));
      free[key] = available.length ? available.join(", ") : "None";
    });
  });
  return free;
}

// ---------- Routes ----------
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.post("/generate", async (req, res) => {
  try {
    const { csvText, roomList } = req.body;
    if (!csvText?.trim() || !roomList?.trim()) {
      return res.status(400).json({ error: "csvText and roomList are required" });
    }

    const constraints = parseCsvConstraints(csvText);
    let finalCsv = "";

    // ---- AI generation ----
    try {
      const prompt = `Generate a strict timetable in CSV format.

Rules:
- Place EVERY preferred slot EXACTLY as requested.
- Never move or ignore preferred slots.
- Fill other slots logically.
- Use format: Subject (Teacher @ Room)
- Empty cells = leave blank
- 1-2 slot must be "LUNCH"

Constraints:
${csvText}

Rooms: ${roomList}

Output ONLY valid CSV starting with "Day,9-10,10-11,...". No extra text.`;

      const aiRes = await axios.post(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
        },
        { headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}` }, timeout: 30_000 }
      );

      finalCsv = aiRes.data.choices[0].message.content.trim();
      if (!finalCsv.startsWith("Day,")) throw new Error("Invalid AI output");
    } catch (aiErr) {
      console.warn("AI failed, using fallback:", aiErr.message);
      finalCsv = buildFallbackCsv(constraints, roomList);
    }

    // ---- Enforce preferred slots (final safety net) ----
    finalCsv = enforcePreferredSlots(finalCsv, constraints);

    // ---- Free rooms ----
    const freeRooms = computeFreeRooms(finalCsv, roomList, constraints);

    res.json({ aiText: finalCsv, freeRooms });
  } catch (err) {
    console.error("Generation error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ---------- Start ----------
const PORT = 5000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Open your browser and go to the link above.`);
});

