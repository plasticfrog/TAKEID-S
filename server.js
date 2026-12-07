const express = require('express');
const app = express();
const path = require('path');
const fs = require('fs');
const port = process.env.PORT || 3000;

app.use(express.static('public'));

// --- CONFIGURATION ---
const LEAGUE = "nba"; 

// --- LOAD DATABASE ---
const dataPath = path.join(__dirname, 'public', 'data.json');
let TAKE_ID_DB = [];

try {
    const rawData = fs.readFileSync(dataPath);
    const json = JSON.parse(rawData);
    
    TAKE_ID_DB = json.map(item => {
        const parts = item.category.split('/').map(s => s.trim());
        const validKeys = ["PTS", "REBS", "ASSTS", "BLKS", "STLS", "FOULS", "FG", "FT", "3-PT FG", "TO", "MINS", "OFF REBS", "FGS", "TECHNICAL", "EJECTED", "BIO"];
        const required = parts.filter(p => validKeys.includes(p));
        return { ...item, required };
    });
    console.log(`Loaded ${TAKE_ID_DB.length} Take IDs.`);
} catch (err) {
    console.error("Error loading data.json:", err);
}

// --- ESPN REQUESTS ---
// Every ESPN call goes through here. Browser-like headers, because ESPN's edge
// has started answering bare server requests with an HTML page instead of
// JSON; and a non-JSON answer throws with its status and opening text, so a
// failure says what ESPN actually sent back.
const ESPN_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9'
};

async function espnFetch(url) {
    const res = await fetch(url, { headers: ESPN_HEADERS });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.includes('json')) {
        const body = (await res.text()).replace(/\s+/g, ' ').slice(0, 200);
        throw new Error(`ESPN ${res.status} (${type || 'no content-type'}) for ${url}: ${body}`);
    }
    return res;
}

// --- THRESHOLDS ---
const THRESHOLDS = {
    "PTS": 8, "REBS": 5, "ASSTS": 4,
    "BLKS": 2, "STLS": 2, "3-PT FG": 3,
    "FG": 4, "FT": 4, "TO": 4, "MINS": 20,
    "OFF REBS": 4
};

// Stats that can ride along in a live ID below their threshold
const LIVE_FILLERS = new Set(["REBS", "ASSTS", "STLS", "BLKS", "FT", "3-PT FG", "FG", "OFF REBS"]);

// --- SEASON AVERAGES CACHE (for SEASON/TONIGHT live tracker categories) ---
// Keyed by athleteId: { avg: { PTS, REBS, ASSTS, ... } | null, fetchedAt }.
// Per player rather than per game, so anyone who checks in after the first
// load (or a game first opened before tip, with an empty box score) still gets
// fetched on the next refresh. Entries expire so averages pick up last night.
const seasonCache = {};
const SEASON_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

// ESPN averages labels -> live tracker stat keys
const LIVE_AVG_KEYS = {
    PTS: "PTS", REB: "REBS", AST: "ASSTS", BLK: "BLKS", STL: "STLS", TO: "TO",
    FG: "FG", FT: "FT", "3PT": "3-PT FG", OR: "OFF REBS", MIN: "MINS",
    "FG%": "FG PCT", "3P%": "3-PT FG PCT", "FT%": "FT PCT"
};

async function fetchSeasonAverages(athleteIds) {
    const now = Date.now();
    const stale = athleteIds.filter(id =>
        !seasonCache[id] || now - seasonCache[id].fetchedAt > SEASON_CACHE_TTL_MS);

    // Batch in groups of 5 to avoid hammering ESPN
    for (let i = 0; i < stale.length; i += 5) {
        const batch = stale.slice(i, i + 5);
        await Promise.all(batch.map(async (id) => {
            try {
                const res = await espnFetch(`https://site.web.api.espn.com/apis/common/v3/sports/basketball/${LEAGUE}/athletes/${id}/stats`);
                const data = await res.json();
                // Same season pick as pregame: this season's row once it has a
                // real sample, null before that ("SEASON" shouldn't mean last year)
                const { season } = parseSeasonAndCareer(data);
                let avg = null;
                if (season) {
                    avg = {};
                    for (const [espn, key] of Object.entries(LIVE_AVG_KEYS)) {
                        if (season[espn] != null) avg[key] = season[espn];
                    }
                }
                seasonCache[id] = { avg, fetchedAt: now };
            } catch {
                // Not cached — a failed fetch is retried on the next refresh
            }
        }));
    }

    const out = {};
    athleteIds.forEach(id => { if (seasonCache[id]?.avg) out[id] = seasonCache[id].avg; });
    return out;
}

// Map SEASON/TONIGHT database categories (5176-5187) to stat keys
const SEASON_TONIGHT_MAP = {
    "5176": "PTS", "5177": "REBS", "5178": "ASSTS", "5179": "BLKS",
    "5180": "FG", "5181": "3-PT FG", "5182": "FT",
    "5183": "FG PCT", "5184": "3-PT FG PCT", "5185": "FT PCT",
    "5186": "OFF REBS"
    // 5187 (TO - SEASON / TONIGHT) is left out on purpose: the scan below flags
    // nights well ABOVE average, and a pile of turnovers isn't a highlight.
};

function getSeasonTonightMatches(playerStats, seasonAvg) {
    if (!seasonAvg) return [];
    const matches = [];
    for (const [id, statKey] of Object.entries(SEASON_TONIGHT_MAP)) {
        const tonight = playerStats[statKey] || 0;
        const season = seasonAvg[statKey] || 0;
        if (season === 0) continue;
        // Only suggest if tonight's number is notably above season average
        // (at least 50% above, or at least +5 for counting stats)
        const diff = tonight - season;
        const pctAbove = diff / season;
        const isCountingStat = !statKey.includes("PCT");
        if (isCountingStat && (pctAbove >= 0.5 || diff >= 5) && tonight >= 5) {
            const item = TAKE_ID_DB.find(t => t.id === id);
            if (item) {
                matches.push({
                    id: item.id,
                    category: item.category,
                    score: Math.min(diff, 10) + 5, // Score high so these surface
                    seasonAvg: Math.round(season * 10) / 10,
                    tonight: tonight
                });
            }
        }
    }
    // Sort by how far above season avg
    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 2); // Max 2 season/tonight suggestions
}

// --- HELPER FUNCTIONS ---
function findStatIndex(names, target) {
    return names.indexOf(target);
}

function getTopMatches(playerStats) {
    const notable = new Set();
    for (const [key, val] of Object.entries(playerStats)) {
        const limit = THRESHOLDS[key] || 999;
        if (val >= limit) notable.add(key);
    }

    const matches = [];
    TAKE_ID_DB.forEach(item => {
        if (!item.required || item.required.length === 0) return;
        
        const catUpper = item.category.toUpperCase();
        if (catUpper.includes("QTR") || catUpper.includes("HALF") || catUpper.includes("SINCE") || catUpper.includes("SEASON")) {
            return;
        }

        // One stat may be a filler — a modest but real number (2 reb, 1 ast) — so a
        // 10-pt, 4-6 night reads "pts / reb / fg" instead of a bare two-stat line.
        // Fillers that only look bad when small (TO, fouls, minutes) still have
        // to clear their threshold.
        const fillers = item.required.filter(req => !notable.has(req));
        if (fillers.length > 1) return;
        if (fillers.length === 1 && !(LIVE_FILLERS.has(fillers[0]) && (playerStats[fillers[0]] || 0) > 0)) return;
        if (fillers.length === item.required.length) return;

        const notableCount = item.required.length - fillers.length;
        const fillerVal = fillers.length ? Math.min(playerStats[fillers[0]], 9) : 0;
        matches.push({
            id: item.id,
            category: item.category,
            // Notable stats carry the line; a filler adds a third stat, and a
            // bigger filler (3 reb over 1 ast) breaks ties
            score: notableCount * 3 + fillers.length + fillerVal / 10,
            required: item.required
        });
    });

    matches.sort((a, b) => b.score - a.score);

    // The playbook repeats stat sets in different orders (5114 PTS / REBS / FG,
    // 5128 PTS / FG / REBS) — offer each set once, so three suggestions are
    // three different graphics. Sort is stable, so the lower ID is kept.
    const seen = new Set();
    const distinct = matches.filter(m => {
        const key = [...m.required].sort().join('|');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    return distinct.slice(0, 3);
}

function getDynamicStatString(stats, topMatches) {
    const statsToShow = new Set();
    
    if (topMatches && topMatches.length > 0) {
        topMatches.forEach(match => {
            if(match.required) {
                match.required.forEach(r => statsToShow.add(r));
            }
        });
    }

    if (stats.PTS > 0) statsToShow.add("PTS");

    const sortedKeys = Array.from(statsToShow).sort((a, b) => {
        const order = ["PTS", "REBS", "ASSTS", "FG", "3-PT FG", "FT", "BLKS", "STLS", "OFF REBS", "MINS"];
        return order.indexOf(a) - order.indexOf(b);
    });

    const parts = [];
    sortedKeys.forEach(key => {
        let val = stats[key];
        if (val == 0 && key !== "PTS") return;

        let label = key.toLowerCase();
        if(key === "3-PT FG") label = "3pm";
        if(key === "REBS") label = "reb";
        if(key === "ASSTS") label = "ast";
        if(key === "BLKS") label = "blk";
        if(key === "STLS") label = "stl";
        if(key === "OFF REBS") label = "oreb";
        
        parts.push(`${val} ${label}`);
    });

    return parts.join(', ');
}

// --- PREGAME: TAKE ID LIBRARY (transcribed from "SR NBA Playbook Library") ---
//
// Take ID shape:  <team><page><jersey><suffix>
//   team   = 1 (away) or 2 (home)   -- the "x" in the playbook
//   page   = 00 / 01 / 02 / 03 / 04 -- the middle pair in "x00__00"
//   jersey = jersey number, zero-padded to 2 digits ("__" in the playbook)
//   suffix = the trailing 2-digit category number
//
// e.g. away team, #23, "Last 5 Games - pts/rbs/ast" (x00__20) => 1 + 00 + 23 + 20 = 1002320
//
// `source` names the parsed data a category needs. Entries with source: null are
// transcribed from the playbook for reference and are skipped by the scorer until
// the matching data is pulled from ESPN — see the note on each family.

// The 10 standard stat trios the playbook repeats for each timeframe (suffix base + 0-9)
const TRIOS_MAIN = [
    { t: "pts/rbs/ast",     stats: ["PTS","REB","AST"] },
    { t: "pts/rbs/fg%",     stats: ["PTS","REB","FG%"] },
    { t: "pts/ast/stl",     stats: ["PTS","AST","STL"] },
    { t: "fg%/ft%/3-pt%",   stats: ["FG%","FT%","3P%"] },
    { t: "min/pts/rbs",     stats: ["MIN","PTS","REB"] },
    { t: "min/pts/ast",     stats: ["MIN","PTS","AST"] },
    { t: "pts/fg%/ft%",     stats: ["PTS","FG%","FT%"] },
    { t: "pts/ast/fg%",     stats: ["PTS","AST","FG%"] },
    { t: "ast/stl/to",      stats: ["AST","STL","TO"] },
    { t: "pts/fg%/3pt%",    stats: ["PTS","FG%","3P%"] },
];

// The 10 "Additional ..." trios (the page-01 families)
const TRIOS_ADDITIONAL = [
    { t: "pts/ast/reb",     stats: ["PTS","AST","REB"] },
    { t: "pts/ast/to",      stats: ["PTS","AST","TO"] },
    { t: "pts/reb/blk",     stats: ["PTS","REB","BLK"] },
    { t: "min/pts/fg%",     stats: ["MIN","PTS","FG%"] },
    { t: "min/pts/to",      stats: ["MIN","PTS","TO"] },
    { t: "pts/reb/to",      stats: ["PTS","REB","TO"] },
    { t: "pts/reb/3pt%",    stats: ["PTS","REB","3P%"] },
    { t: "pts/ast/3pt%",    stats: ["PTS","AST","3P%"] },
    { t: "pts/reb/ft%",     stats: ["PTS","REB","FT%"] },
    { t: "pts/ast/ft%",     stats: ["PTS","AST","FT%"] },
];

// Single-game lines (the Last Game families, suffix base + 0-4)
const GAME_MAIN = [
    { t: "pts/reb/ast/min",       stats: ["PTS","REB","AST","MIN"] },
    { t: "pts/fgm-fga/reb/min",   stats: ["PTS","FG","REB","MIN"] },
    { t: "pts/fgm-fga/ast/min",   stats: ["PTS","FG","AST","MIN"] },
    { t: "fgm-fga/ftm-fta/pts",   stats: ["FG","FT","PTS"] },
    { t: "fgm-fga/3ptm-3pta/pts", stats: ["FG","3PT","PTS"] },
];

// "Additional" single-game lines (suffix base + 0-9)
const GAME_ADDITIONAL = [
    { t: "pts/ast/reb",           stats: ["PTS","AST","REB"] },
    { t: "pts/reb/fgm-fga",       stats: ["PTS","REB","FG"] },
    { t: "pts/ast/stl",           stats: ["PTS","AST","STL"] },
    { t: "min/pts/fgm-fga",       stats: ["MIN","PTS","FG"] },
    { t: "min/pts/reb",           stats: ["MIN","PTS","REB"] },
    { t: "min/pts/ast",           stats: ["MIN","PTS","AST"] },
    { t: "pts/ast/fgm-fga",       stats: ["PTS","AST","FG"] },
    { t: "pts/ast/to",            stats: ["PTS","AST","TO"] },
    { t: "pts/fgm-fga/ftm-fta",   stats: ["PTS","FG","FT"] },
    { t: "pts/fgm-fga/3ptm-3pta", stats: ["PTS","FG","3PT"] },
];

// Expand one playbook family into category entries. `base` is the family's first
// suffix; entries count up from there in playbook order.
function family({ page, base, label, group, source, patterns }) {
    return patterns.map((p, i) => ({
        page,
        suffix: String(base + i).padStart(2, '0'),
        group,
        source,
        title: `${label} - ${p.t}`,
        stats: p.stats,
    }));
}

const PREGAME_CATEGORIES = [
    // =========================================================================
    // WIRED UP — the scorer has parsed data for these
    // =========================================================================

    // Last 5 Games (x00__20-29) — HIGH PRIORITY (recent trends)
    ...family({ page: "00", base: 20, label: "Last 5 Games", group: "Last 5", source: "last5", patterns: TRIOS_MAIN }),

    // Last Game Stats (x00__50-54) + Additional Last Game Stats (x01__50-59)
    ...family({ page: "00", base: 50, label: "Last Game", group: "Last Game", source: "lastGame", patterns: GAME_MAIN }),
    ...family({ page: "01", base: 50, label: "Last Game", group: "Last Game", source: "lastGame", patterns: GAME_ADDITIONAL }),

    // Last Game vs. Opponent (x00__55-59) + Additional (x01__60-69)
    // NOTE: playbook has a typo on x00__57 ("ast/smin"); corrected to min here.
    ...family({ page: "00", base: 55, label: "Last Game vs. Opp", group: "Last vs Opp", source: "lastVsOpp", patterns: GAME_MAIN }),
    ...family({ page: "01", base: 60, label: "Last Game vs. Opp", group: "Last vs Opp", source: "lastVsOpp", patterns: GAME_ADDITIONAL }),

    // Career Averages (x00__80-89)
    ...family({ page: "00", base: 80, label: "Career", group: "Career", source: "career", patterns: TRIOS_MAIN }),

    // Season Averages (x00__00-09) + Additional Season Averages (x01__00-09) — fallback
    ...family({ page: "00", base: 0, label: "Season", group: "Season", source: "season", patterns: TRIOS_MAIN }),
    ...family({ page: "01", base: 0, label: "Season", group: "Season", source: "season", patterns: TRIOS_ADDITIONAL }),

    // Last Season (x01__10-19) — stands in for Season before this season has a
    // real sample, so game one has last season's standouts to work with.
    // parseSeasonAndCareer populates `season` OR `lastSeason`, never both.
    ...family({ page: "01", base: 10, label: "Last Season", group: "Last Season", source: "lastSeason", patterns: TRIOS_MAIN }),

    // Biographical Info (x04__01-07) — fallback for players with no notable stat
    // line, and the only thing available for a rookie before their first game.
    // preferredBioSuffix() picks the variant matching what we know about them.
    { page: "04", suffix: "01", group: "Bio", source: "bio", title: "Draft info, Hometown", stats: [] },
    { page: "04", suffix: "02", group: "Bio", source: "bio", title: "Draft info, College", stats: [] },
    { page: "04", suffix: "03", group: "Bio", source: "bio", title: "Height, Weight, Age, Experience, Hometown", stats: [] },
    { page: "04", suffix: "04", group: "Bio", source: "bio", title: "Height, Weight, Age, Experience, Draft Info, Hometown", stats: [] },
    { page: "04", suffix: "05", group: "Bio", source: "bio", title: "Height, Weight, Age, Experience, Undrafted, Hometown", stats: [] },
    { page: "04", suffix: "06", group: "Bio", source: "bio", title: "Undrafted, College", stats: [] },
    { page: "04", suffix: "07", group: "Bio", source: "bio", title: "Undrafted, Hometown", stats: [] },

    // =========================================================================
    // REFERENCE ONLY — transcribed from the playbook, no data source yet.
    // buildStorylines never picks these (source: null), so they can never emit
    // an ID backed by numbers we have not actually fetched.
    // =========================================================================

    // This Month (x00__10-19) — needs the game log filtered to the current month
    ...family({ page: "00", base: 10, label: "This Month", group: "This Month", source: null, patterns: TRIOS_MAIN }),

    // Career vs. Opponent (x00__30-39) + Additional (x01__30-39) — needs career splits by team
    ...family({ page: "00", base: 30, label: "Career vs. Opp", group: "Career vs Opp", source: null, patterns: TRIOS_MAIN }),
    ...family({ page: "01", base: 30, label: "Career vs. Opp", group: "Career vs Opp", source: null, patterns: TRIOS_ADDITIONAL }),

    // Current Homestand (x00__40-49) — needs the team schedule to find homestand bounds
    ...family({ page: "00", base: 40, label: "Current Homestand", group: "Homestand", source: null, patterns: TRIOS_MAIN }),

    // Home vs. Road Comparisons (x00__60-63) — needs home/road splits
    { page: "00", suffix: "60", group: "Home vs Road", source: null, title: "Home vs. Road - pts/fg%", stats: [] },
    { page: "00", suffix: "61", group: "Home vs Road", source: null, title: "Home vs. Road - fg%/3pt%", stats: [] },
    { page: "00", suffix: "62", group: "Home vs Road", source: null, title: "Home vs. Road - pts/ft%", stats: [] },
    { page: "00", suffix: "63", group: "Home vs Road", source: null, title: "Home vs. Road - fouls/disqualifications", stats: [] },

    // In Wins vs. Losses Comparisons (x00__64-67) — needs win/loss splits
    { page: "00", suffix: "64", group: "Wins vs Losses", source: null, title: "In Wins vs. Losses - pts/fg%", stats: [] },
    { page: "00", suffix: "65", group: "Wins vs Losses", source: null, title: "In Wins vs. Losses - fg%/3pt%", stats: [] },
    { page: "00", suffix: "66", group: "Wins vs Losses", source: null, title: "In Wins vs. Losses - pts/ft%", stats: [] },
    { page: "00", suffix: "67", group: "Wins vs Losses", source: null, title: "In Wins vs. Losses - pts/reb", stats: [] },

    // Player Last Times (x00__68-76, x01__75-76) — needs multi-season game log search
    { page: "00", suffix: "68", group: "Last Times", source: null, title: "Last 20-point game", stats: [] },
    { page: "00", suffix: "69", group: "Last Times", source: null, title: "Last 30-point game", stats: [] },
    { page: "00", suffix: "70", group: "Last Times", source: null, title: "Last 40-point game", stats: [] },
    { page: "00", suffix: "71", group: "Last Times", source: null, title: "Last 3-point FG", stats: [] },
    { page: "00", suffix: "72", group: "Last Times", source: null, title: "Last Disqualification", stats: [] },
    { page: "00", suffix: "73", group: "Last Times", source: null, title: "Last Double-Double w/ stats", stats: [] },
    { page: "00", suffix: "74", group: "Last Times", source: null, title: "Last Triple-Double w/ stats", stats: [] },
    { page: "00", suffix: "75", group: "Last Times", source: null, title: "Career High points", stats: [] },
    { page: "00", suffix: "76", group: "Last Times", source: null, title: "Last Time Scored Less Than 10 Points", stats: [] },
    { page: "01", suffix: "75", group: "Last Times", source: null, title: "Career High assists", stats: [] },
    { page: "01", suffix: "76", group: "Last Times", source: null, title: "Career High rebounds", stats: [] },

    // Season Average vs. Today (x00__90-96, x01__92-94) — in-game shells, filled live
    { page: "00", suffix: "90", group: "Avg vs Today", source: null, title: "Season Point Average vs. Today", stats: [] },
    { page: "00", suffix: "91", group: "Avg vs Today", source: null, title: "Season FG Pct vs. Today", stats: [] },
    { page: "00", suffix: "92", group: "Avg vs Today", source: null, title: "Season FT Pct vs. Today", stats: [] },
    { page: "00", suffix: "93", group: "Avg vs Today", source: null, title: "Season 3pt Pct vs. Today", stats: [] },
    { page: "00", suffix: "94", group: "Avg vs Today", source: null, title: "Season Minutes Average vs. Today", stats: [] },
    // TODO(playbook): x00__95 is listed twice — "Season PPG and FT Pct vs Today" and
    // "Season Reb/Game vs. Today". First listing kept; needs a ruling.
    { page: "00", suffix: "95", group: "Avg vs Today", source: null, title: "Season PPG and FT Pct vs. Today", stats: [] },
    { page: "01", suffix: "92", group: "Avg vs Today", source: null, title: "Career/season FT% vs. Today", stats: [] },
    { page: "01", suffix: "93", group: "Avg vs Today", source: null, title: "Season PPG, APG, RPG vs. Today", stats: [] },
    { page: "01", suffix: "94", group: "Avg vs Today", source: null, title: "Postseason PPG, APG, RPG vs. Today", stats: [] },

    // Streaks (x01__72-73) — needs game-log streak scan
    { page: "01", suffix: "72", group: "Streaks", source: null, title: "Streak - Games with 10+ Points", stats: [] },
    { page: "01", suffix: "73", group: "Streaks", source: null, title: "Streak - Games with a Double Double", stats: [] },

    // Career Postseason (x02__00-09) / This Postseason (x02__10-19) / Play-In Round (x03__00-08)
    ...family({ page: "02", base: 0, label: "Career Postseason", group: "Postseason", source: null, patterns: TRIOS_MAIN }),
    ...family({ page: "02", base: 10, label: "This Postseason", group: "Postseason", source: null, patterns: TRIOS_MAIN }),
    ...family({ page: "03", base: 0, label: "Play-In Round", group: "Play-In", source: null, patterns: TRIOS_MAIN.slice(0, 9) }),

    // In-Season Tournament / NBA Cup (x03__10-19, x03__20-29, x03__30-39)
    // NOTE: the playbook lists these as x03__10 then x00__11-19 (and the same for the
    // 20s/30s). Read as a transcription slip — all of page 03 here.
    ...family({ page: "03", base: 10, label: "IST Career", group: "IST", source: null, patterns: TRIOS_MAIN }),
    ...family({ page: "03", base: 20, label: "IST Last Season", group: "IST", source: null, patterns: TRIOS_MAIN }),
    ...family({ page: "03", base: 30, label: "IST This Season", group: "IST", source: null, patterns: TRIOS_MAIN }),

    // Last Few Seasons (x03__50-57)
    { page: "03", suffix: "50", group: "Last Few Seasons", source: null, title: "Last Few Seasons - Points Per Game", stats: [] },
    { page: "03", suffix: "51", group: "Last Few Seasons", source: null, title: "Last Few Seasons - Rebounds Per Game", stats: [] },
    { page: "03", suffix: "52", group: "Last Few Seasons", source: null, title: "Last Few Seasons - Assists Per Game", stats: [] },
    { page: "03", suffix: "53", group: "Last Few Seasons", source: null, title: "Last Few Seasons - Field Goal Pct", stats: [] },
    { page: "03", suffix: "54", group: "Last Few Seasons", source: null, title: "Last Few Seasons - 3-pt Field Goal Pct", stats: [] },
    { page: "03", suffix: "55", group: "Last Few Seasons", source: null, title: "Last Few Seasons - 2-pt Field Goal Pct", stats: [] },
    { page: "03", suffix: "56", group: "Last Few Seasons", source: null, title: "Last Few Seasons - Free Throw Pct", stats: [] },
    { page: "03", suffix: "57", group: "Last Few Seasons", source: null, title: "Last Few Seasons - 3-pt Field Goals Made", stats: [] },

    // Quick-Build Empty Shells (x00__96-98) — manual builds, never auto-picked
    // TODO(playbook): x00__96 collides with "Season Ast/Game vs. Today"; needs a ruling.
    { page: "00", suffix: "96", group: "Shell", source: null, title: "2-Line Lower-Third", stats: [] },
    { page: "00", suffix: "97", group: "Shell", source: null, title: "1-Line Nub", stats: [] },
    { page: "00", suffix: "98", group: "Shell", source: null, title: "1-Line Lower-Third with Note", stats: [] },
];

// --- PREGAME: FETCH REAL PLAYER DATA FROM ESPN ---
async function fetchPlayerStats(athleteId) {
    const base = `https://site.web.api.espn.com/apis/common/v3/sports/basketball/${LEAGUE}/athletes/${athleteId}`;
    try {
        const [statsRes, logRes, bioRes] = await Promise.all([
            espnFetch(`${base}/stats`),
            espnFetch(`${base}/gamelog`),
            // College only lives on the athlete root — the roster payload returns
            // an empty college object. Failing this shouldn't lose the player.
            espnFetch(base).catch(() => null)
        ]);
        const statsData = await statsRes.json();
        const logData = await logRes.json();
        let bioData = null;
        if (bioRes && bioRes.ok) {
            try { bioData = await bioRes.json(); } catch (e) { bioData = null; }
        }
        return { statsData, logData, bioData };
    } catch (err) {
        console.error(`Failed to fetch stats for athlete ${athleteId}:`, err.message);
        return null;
    }
}

// --- PREGAME: BIO FACTS FOR THE x04 LOWER-THIRDS ---
// Split across two payloads: the athlete root has college and the ready-made
// display strings, the roster entry has draft and birthplace as structured data.
function parseBio(bioData, rosterAthlete) {
    const a = (bioData && (bioData.athlete || bioData)) || {};
    const r = rosterAthlete || {};

    const college = (a.college && (a.college.shortName || a.college.name)) || null;
    const draft = a.displayDraft || (r.draft && r.draft.displayText) || null;
    const hometown = a.displayBirthPlace || (r.birthPlace
        ? [r.birthPlace.city, r.birthPlace.state || r.birthPlace.country].filter(Boolean).join(', ')
        : null);

    const years = r.experience && typeof r.experience.years === 'number' ? r.experience.years : null;
    const experience = a.displayExperience || (years === null ? null : (years === 0 ? 'Rookie' : `${years} yrs`));

    return {
        college,
        draft,
        hometown,
        experience,
        height: a.displayHeight || r.displayHeight || null,
        weight: a.displayWeight || r.displayWeight || null,
        age: a.age != null ? a.age : (r.age != null ? r.age : null),
        // ESPN simply omits draft data for undrafted players
        drafted: !!draft,
        isRookie: /rookie/i.test(experience || '') || years === 0
    };
}

// Which x04 variant fits what we actually know. Rookies lead with school and
// draft year — before a debut that IS the story — while veterans get the fuller
// height/weight/age/experience line.
function preferredBioSuffix(bio) {
    if (!bio) return "04";
    if (bio.isRookie) {
        if (bio.college) return bio.drafted ? "02" : "06";  // Draft info, College | Undrafted, College
        return bio.drafted ? "01" : "07";                   // Draft info, Hometown | Undrafted, Hometown
    }
    if (bio.drafted) return "04";   // Ht, Wt, Age, Exp, Draft Info, Hometown
    if (bio.hometown) return "05";  // Ht, Wt, Age, Exp, Undrafted, Hometown
    return "03";                    // Ht, Wt, Age, Exp, Hometown
}

// Fill a bio category's description with the player's real values, following
// whatever that variant's title promises.
function bioDesc(title, bio) {
    if (!bio) return title;
    const parts = [];
    if (/height/i.test(title)) {
        if (bio.height) parts.push(bio.height);
        if (bio.weight) parts.push(bio.weight);
        if (bio.age != null) parts.push(`age ${bio.age}`);
        if (bio.experience) parts.push(bio.experience);
    }
    if (/draft info/i.test(title) && bio.draft) parts.push(bio.draft);
    if (/undrafted/i.test(title)) parts.push('Undrafted');
    if (/college/i.test(title) && bio.college) parts.push(bio.college);
    if (/hometown/i.test(title) && bio.hometown) parts.push(bio.hometown);
    return parts.length ? parts.join(' / ') : title;
}

// ESPN labels a season by the year it ENDS in (2025-26 => 2026). The NBA season
// tips off in October, so from September on we're in the season ending next year.
function currentSeasonEndYear(now = new Date()) {
    return now.getMonth() >= 8 ? now.getFullYear() + 1 : now.getFullYear();
}

// Games a player needs this season before current-season averages beat last
// season's. Below this, a handful of games isn't a story — last season is.
const MIN_SEASON_GP = 5;

function parseSeasonAndCareer(statsData) {
    const avgCat = (statsData.categories || []).find(c => c.name === 'averages');
    if (!avgCat) return { season: null, lastSeason: null, lastSeasonLabel: null, career: null };

    const labels = avgCat.labels || [];
    const seasons = avgCat.statistics || [];
    const careerRaw = avgCat.totals || [];

    const mapRow = (row) => {
        const obj = {};
        labels.forEach((label, i) => {
            let val = row[i];
            if (typeof val === 'string' && val.includes('-')) val = val.split('-')[0];
            obj[label] = parseFloat(val) || 0;
        });
        return obj;
    };

    const rows = seasons.map(s => ({
        year: s.season?.year,
        label: s.season?.displayName || '',
        stats: mapRow(s.stats)
    }));

    // For a player traded mid-season ESPN emits one row per team plus a combined
    // "Totals" row, and the combined row comes last — so search newest-first.
    const newestFirst = [...rows].reverse();
    const thisYear = currentSeasonEndYear();
    const current = newestFirst.find(r => r.year === thisYear) || null;
    const prior = newestFirst.find(r => r.year && r.year < thisYear) || null;

    // Exactly one of these is handed to the scorer, so only one ID family can
    // fire: "Season" (x00__00-09) once there's a real sample this season, and
    // "Last Season" (x01__10-19) before that — including game one, when the
    // current season has no row at all.
    const useCurrent = !!current && (current.stats.GP || 0) >= MIN_SEASON_GP;
    const career = careerRaw.length > 0 ? mapRow(careerRaw) : null;

    return {
        season: useCurrent ? current.stats : null,
        lastSeason: useCurrent ? null : (prior ? prior.stats : null),
        lastSeasonLabel: useCurrent ? null : (prior ? prior.label : null),
        career
    };
}

function parseLast5AndLastGame(logData, opponentAbbrev) {
    // Only THIS season's regular-season games count as recent form. Before game
    // one the log still holds last season (and the playoffs), and a game from five
    // months ago is not a "Last Game" story — those categories should just sit out.
    const thisYear = currentSeasonEndYear();
    const seasonType = (logData.seasonTypes || []).find(st => {
        const name = st.displayName || '';
        const m = /^(\d{4})-(\d{2})/.exec(name);
        if (!m) return false;
        const endYear = Math.floor(Number(m[1]) / 100) * 100 + Number(m[2]);
        return endYear === thisYear && /regular season/i.test(name);
    });
    if (!seasonType) return { last5: null, lastGame: null, lastVsOpp: null };

    const labels = logData.labels || [];

    // Collect all games in order (months are reverse chronological)
    const allGames = [];
    for (const month of (seasonType.categories || [])) {
        for (const ev of (month.events || [])) {
            allGames.push(ev);
        }
    }
    if (allGames.length === 0) return { last5: null, lastGame: null, lastVsOpp: null };

    const mapGame = (ev) => {
        const obj = {};
        labels.forEach((label, i) => {
            let val = ev.stats[i];
            if (label === 'FG' || label === '3PT' || label === 'FT') {
                obj[label + '_STR'] = val;
                obj[label] = parseFloat((val || '0').split('-')[0]) || 0;
            } else {
                obj[label] = parseFloat(val) || 0;
            }
        });
        const meta = (logData.events || {})[ev.eventId];
        if (meta) {
            obj._opponent = meta.opponent?.abbreviation || '?';
            obj._result = meta.gameResult || '?';
            obj._date = meta.gameDate || '';
        }
        return obj;
    };

    const mappedGames = allGames.map(mapGame);
    const lastGame = mappedGames[0];
    const last5Raw = mappedGames.slice(0, 5);

    // Find last game vs this specific opponent
    let lastVsOpp = null;
    if (opponentAbbrev) {
        lastVsOpp = mappedGames.find(g => g._opponent === opponentAbbrev) || null;
    }

    // Average the last 5
    const last5 = {};
    if (last5Raw.length > 0) {
        const numericKeys = labels.filter(l => !['FG','3PT','FT'].includes(l));
        numericKeys.forEach(key => {
            last5[key] = parseFloat((last5Raw.reduce((s, g) => s + g[key], 0) / last5Raw.length).toFixed(1));
        });
        ['FG','3PT','FT'].forEach(key => {
            last5[key] = parseFloat((last5Raw.reduce((s, g) => s + g[key], 0) / last5Raw.length).toFixed(1));
        });
        ['FG','3PT','FT'].forEach(key => {
            const pctLabel = key === 'FG' ? 'FG%' : key === '3PT' ? '3P%' : 'FT%';
            const totalMade = last5Raw.reduce((s, g) => s + parseFloat((g[key + '_STR'] || '0').split('-')[0] || 0), 0);
            const totalAtt = last5Raw.reduce((s, g) => s + parseFloat((g[key + '_STR'] || '0-0').split('-')[1] || 0), 0);
            if (totalAtt > 0) last5[pctLabel] = parseFloat(((totalMade / totalAtt) * 100).toFixed(1));
        });
    }

    return { last5, lastGame, lastVsOpp, last5Raw };
}

// --- PREGAME: CALIFORNIA CONNECTION ---
// Not a category of its own in the playbook, so a California tie rides on the
// bio variant that actually surfaces it: a Hometown line for a player from
// California, a College line for one who played there.
//
// ESPN's college object carries no state, and its naming is inconsistent
// ("Fresno St", not "Fresno State"), so names are normalized and matched
// against this list. Normalization folds "State" to "St", drops punctuation
// and lowercases, so either spelling resolves.
const CA_COLLEGES = new Set([
    "ucla", "usc", "southern california", "stanford", "california", "cal",
    "san diego st", "san jose st", "fresno st", "sacramento st", "long beach st",
    "cal st fullerton", "csu fullerton", "cal st northridge", "csu northridge",
    "cal st bakersfield", "csu bakersfield", "cal poly", "cal baptist",
    "california baptist", "uc irvine", "uc davis", "uc riverside",
    "uc santa barbara", "uc san diego", "saint marys", "st marys",
    "santa clara", "san francisco", "pepperdine", "loyola marymount",
    "san diego", "pacific"
]);

function normalizeCollege(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/[.'’]/g, '')
        .replace(/\buniversity\b/g, '')
        .replace(/\bstate\b/g, 'st')
        .replace(/\s+/g, ' ')
        .trim();
}

// Which bio variant to surface for a California player, or null for everyone else.
function californiaTie(bio) {
    if (!bio) return null;
    const fromCA = /,\s*(CA|California)\s*$/i.test(bio.hometown || '');
    const collegeInCA = !!bio.college && CA_COLLEGES.has(normalizeCollege(bio.college));
    if (!fromCA && !collegeInCA) return null;

    // Plenty of players are both. Being from California reads as the stronger
    // local story, so it wins the slot — swap PREFER to "college" to flip that.
    const PREFER = "hometown";
    const kind = (fromCA && collegeInCA) ? PREFER : (fromCA ? "hometown" : "college");

    return {
        kind,
        // Hometown-bearing variants: x04__01 drafted / x04__07 undrafted
        // College-bearing variants:  x04__02 drafted / x04__06 undrafted
        suffix: kind === "hometown"
            ? (bio.drafted ? "01" : "07")
            : (bio.drafted ? "02" : "06"),
        detail: kind === "hometown" ? bio.hometown : bio.college
    };
}

// --- PREGAME: BUILD STORYLINES FOR A PLAYER ---
//
// Every storyline makes one claim that has to be true for this player, judged
// against his own baseline (`ref`): this season once there's a sample, last
// season before that.
//
//   Hot stretch    Last 5 clearly above his average in pts, reb or ast (or from three)
//   Big last game  25+ pts, a double-double, or well above his own scoring level
//   Vs. opponent   a strong night the last time he saw tonight's opponent
//   Career year    this season clearly ABOVE his career — never a decline story
//
// What a player gets depends on his role:
//
//   rotation (15+ min)     his best season-averages line, plus up to 2 storylines
//   bench                  his best season-averages line, plus 1 storyline if earned
//   no games this season   his best Last Season line, labeled with the year (likely out)
//   rookie, no averages    a bio lower-third, plus a storyline if he's earned one
//
// A California tie adds its extra bio item on top of any of these.

// Minutes per game that make a player part of the rotation
const ROTATION_MIN = 15;

// "Clearly above" needs a relative jump AND a raw gap, plus a floor so a
// 3-to-4 ppg bump off the bench doesn't read as a hot streak.
const HOT_RULES = {
    PTS: { pct: 0.20, gap: 3,   floor: 12 },
    REB: { pct: 0.25, gap: 2,   floor: 6 },
    AST: { pct: 0.25, gap: 1.5, floor: 4 },
};

// Career averages only say something once there's real history behind them,
// not a second-year player whose career is mostly this season.
const CAREER_MIN_EXTRA_GP = 40;

function findCat(group, page, suffix) {
    return PREGAME_CATEGORIES.find(c => c.group === group && c.page === page && c.suffix === suffix);
}

// "26.8 pts", "10-19 fg", "42.9% 3pt". Game logs keep made-attempted strings.
function fmtStat(source, st) {
    const label = { "FG%": "fg", "3P%": "3pt", "FT%": "ft", "3PT": "3pt" }[st] || st.toLowerCase();
    if (st.includes('%')) return `${(source && source[st]) || 0}% ${label}`;
    const val = (source && (source[st + '_STR'] || source[st])) || 0;
    return `${val} ${label}`;
}

function statLine(cat, source) {
    return cat.stats.map(st => fmtStat(source, st)).join(' / ');
}

// "Nov 12" from an ESPN game date
function shortDate(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
}

// Last 5 clearly above his own average
function hotStretch(last5, last5Games, ref, refLabel) {
    if (!last5 || !ref || last5Games < 5) return null;

    let strength = 0;
    for (const [st, r] of Object.entries(HOT_RULES)) {
        const now = last5[st] || 0;
        const base = ref[st] || 0;
        if (base <= 0) continue;
        if (now >= r.floor && now - base >= r.gap && (now - base) / base >= r.pct) {
            strength += (now - base) / base;
        }
    }
    if (strength > 0) {
        const cat = findCat("Last 5", "00", "20"); // pts/rbs/ast
        return { cat, strength, desc: `${statLine(cat, last5)} (${refLabel}: ${statLine(cat, ref)})` };
    }

    // Hot from three: real volume, a good number, and well above his own mark
    const made = last5['3PT'] || 0;
    const pct = last5['3P%'] || 0;
    const refPct = ref['3P%'] || 0;
    if (made >= 2.5 && pct >= 40 && refPct > 0 && pct - refPct >= 6) {
        const cat = findCat("Last 5", "00", "29"); // pts/fg%/3pt%
        return { cat, strength: (pct - refPct) / refPct, desc: `${statLine(cat, last5)} (${refLabel}: ${statLine(cat, ref)})` };
    }
    return null;
}

// A single game worth a graphic. `bar` is how many points clear it outright.
function standoutGame(game, ref, bar) {
    if (!game) return null;
    const pts = game.PTS || 0;
    const refPts = (ref && ref.PTS) || 0;
    const doubleDouble = [pts, game.REB || 0, game.AST || 0].filter(x => x >= 10).length >= 2;
    const wellAbove = pts >= 15 && refPts > 0 && pts >= refPts * 1.3;
    if (pts < bar && !doubleDouble && !wellAbove) return null;

    let strength = refPts > 0 ? pts / refPts - 1 : 0.3;
    if (doubleDouble) strength += 0.3;
    if (pts >= 30) strength += 0.3;
    return { strength, threes: (game['3PT'] || 0) >= 5 };
}

function bigLastGame(lastGame, ref) {
    const hit = standoutGame(lastGame, ref, 25);
    if (!hit) return null;
    // A night built on threes gets the shooting line, everything else the full line
    const cat = findCat("Last Game", "00", hit.threes ? "54" : "50");
    return { cat, strength: hit.strength, desc: `${statLine(cat, lastGame)} (vs ${lastGame._opponent}, ${shortDate(lastGame._date)})` };
}

function vsOpponent(lastVsOpp, ref) {
    const hit = standoutGame(lastVsOpp, ref, 20);
    if (!hit) return null;
    const cat = findCat("Last vs Opp", "00", hit.threes ? "59" : "55");
    // A small edge over "Last Game" — it's specific to tonight
    return { cat, strength: hit.strength + 0.1, desc: `${statLine(cat, lastVsOpp)} (vs ${lastVsOpp._opponent}, ${shortDate(lastVsOpp._date)})` };
}

// This season clearly above his career numbers
function careerYear(season, career) {
    if (!season || !career) return null;
    if ((career.GP || 0) - (season.GP || 0) < CAREER_MIN_EXTRA_GP) return null;

    let strength = 0;
    for (const [st, r] of Object.entries(HOT_RULES)) {
        const now = season[st] || 0;
        const base = career[st] || 0;
        if (base <= 0) continue;
        if (now >= r.floor && now - base >= r.gap && (now - base) / base >= r.pct) {
            strength += (now - base) / base;
        }
    }
    if (strength === 0) return null;
    const cat = findCat("Career", "00", "80"); // pts/rbs/ast
    return { cat, strength, desc: `${statLine(cat, career)} (This Season: ${statLine(cat, season)})` };
}

// How much each average stands out league-wide, 0-3. Percentages only count
// with real volume behind them — 2-of-3 from deep isn't a shooting story.
// Minutes and turnovers never help a line.
const AVG_TIERS = {
    PTS:   [25, 18, 12],
    REB:   [10, 7, 5],
    AST:   [8, 5, 3],
    STL:   [2, 1.5, 1.2],
    BLK:   [2.2, 1.6, 1.2],
    "FG%": [60, 55, 50],
    "3P%": [42, 40, 38],
    "FT%": [92, 88, 85],
};
const PCT_VOLUME = { "FG%": ["FG", 3], "3P%": ["3PT", 1.5], "FT%": ["FT", 2] };

function avgStandout(st, avgs) {
    const tiers = AVG_TIERS[st];
    if (!tiers) return 0;
    const vol = PCT_VOLUME[st];
    if (vol && (avgs[vol[0]] || 0) < vol[1]) return 0;
    const val = avgs[st] || 0;
    if (val >= tiers[0]) return 3;
    if (val >= tiers[1]) return 2;
    if (val >= tiers[2]) return 1;
    return 0;
}

// The averages trio that shows this player best: a rim protector gets
// pts/reb/blk, a shooter pts/fg%/3pt%. A stat that doesn't stand out costs a
// point, so weak numbers aren't put on screen just to fill a slot, and another
// combo has to clearly beat pts/reb/ast to replace it.
const AVG_SWAP_MARGIN = 1.5;
function bestAveragesLine(group, avgs, item, label) {
    const candidates = PREGAME_CATEGORIES.filter(c => c.group === group && c.source);
    const isDefault = (c) => c.stats.join() === "PTS,REB,AST" && c.page === (group === "Season" ? "00" : "01");
    const PCT = new Set(["FG%", "3P%", "FT%"]);

    const scoreOf = (cat) => {
        const parts = cat.stats.map(st => avgStandout(st, avgs));
        return parts.reduce((a, b) => a + b, 0) - parts.filter(p => p === 0).length;
    };

    const fallback = candidates.find(isDefault);
    let best = fallback, bestScore = scoreOf(fallback) + AVG_SWAP_MARGIN;
    for (const cat of candidates) {
        if (cat.stats.every(st => PCT.has(st))) continue; // never a percentages-only line
        // Swapping off pts/reb/ast needs a real standout (not just "decent"), and
        // any shooting percentage on screen has to be a good one
        if (!cat.stats.some(st => st !== "PTS" && avgStandout(st, avgs) >= 2)) continue;
        if (cat.stats.some(st => PCT.has(st) && avgStandout(st, avgs) === 0)) continue;
        const score = scoreOf(cat);
        if (score > bestScore) { best = cat; bestScore = score; }
    }
    return item(best, statLine(best, avgs) + label);
}

function buildStorylines({ season, lastSeason, lastSeasonLabel, career, last5, last5Games, lastGame, lastVsOpp, teamPrefix, jersey, bio }) {
    // <team><page><jersey><suffix> — see the Take ID shape note on PREGAME_CATEGORIES
    const codeFor = (cat) => `${teamPrefix}${cat.page}${jersey}${cat.suffix}`;
    const item = (cat, desc) => ({ code: codeFor(cat), title: cat.title, desc });

    const ref = season || lastSeason;
    const refLabel = season ? "Season" : "Last Season";

    const bioItem = () => {
        const cat = findCat("Bio", "04", preferredBioSuffix(bio));
        return item(cat, bioDesc(cat.title, bio));
    };

    // The same game can be both his last game and his last game vs. tonight's
    // opponent — only tell it once, as the opponent story.
    const sameGame = lastGame && lastVsOpp && lastGame._date === lastVsOpp._date;

    const stories = [
        hotStretch(last5, last5Games, ref, refLabel),
        sameGame ? null : bigLastGame(lastGame, ref),
        vsOpponent(lastVsOpp, ref),
        careerYear(season, career),
    ]
        .filter(Boolean)
        .sort((a, b) => b.strength - a.strength)
        .map(s => item(s.cat, s.desc));

    // Every player with averages gets an averages line — this season once
    // there's a sample, last season (labeled with the year) before that.
    const averages = () => season
        ? bestAveragesLine("Season", season, item, "")
        : bestAveragesLine("Last Season", lastSeason, item, ` (${lastSeasonLabel})`);

    let out;
    if (!ref) {
        // Rookie with no averages yet
        out = [bioItem(), ...stories.slice(0, 1)];
    } else if (!season && !lastGame) {
        // Hasn't played this season — just the last-season line
        out = [averages()];
    } else if ((ref.MIN || 0) >= ROTATION_MIN) {
        out = [averages(), ...stories.slice(0, 2)];
    } else {
        // Bench: averages, plus his best storyline if he's earned one
        out = [averages(), ...stories.slice(0, 1)];
    }

    return withCalifornia(out, bio, codeFor);
}

// Append the California item as an extra slot beyond the usual lines. Skipped
// when the picks already include that exact bio line, so it never doubles up.
function withCalifornia(out, bio, codeFor) {
    const tie = californiaTie(bio);
    if (!tie) return out;

    const cat = findCat("Bio", "04", tie.suffix);
    if (!cat || out.some(o => o.code === codeFor(cat))) return out;

    return [...out, {
        code: codeFor(cat),
        title: cat.title,
        desc: bioDesc(cat.title, bio),
        tag: tie.kind === "hometown" ? `From ${tie.detail}` : `Played at ${tie.detail}`
    }];
}

// --- API ENDPOINTS ---

// What actually went wrong, for the 500 response and the logs — "fetch failed"
// alone hides the cause (DNS, refused connection, a blocked IP, ...).
function errorDetail(err) {
    const cause = err && err.cause;
    return [err && err.message, cause && (cause.code || cause.message)].filter(Boolean).join(' — ');
}

// NEW: Endpoint to populate the 30 teams for the Pregame dropdown
app.get('/api/teams', async (req, res) => {
    try {
        const response = await espnFetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/teams?limit=30`);
        const data = await response.json();
        const teams = data.sports[0].leagues[0].teams.map(t => ({ id: t.team.id, name: t.team.displayName, abbrev: t.team.abbreviation }));
        teams.sort((a, b) => a.name.localeCompare(b.name));
        res.json(teams);
    } catch (err) { 
        console.error("Failed to fetch teams:", errorDetail(err));
        res.status(500).json({ error: "Failed to fetch teams", detail: errorDetail(err) }); 
    }
});

// Endpoint to process the Pregame Matchup (real ESPN data)
app.get('/api/pregame', async (req, res) => {
    try {
        const { away, home } = req.query;
        if (!away || !home) return res.status(400).json({ error: "Missing teams" });

        // Fetch both rosters to get team abbreviations for opponent lookups
        const [awayRes, homeRes] = await Promise.all([
            espnFetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/teams/${away}?enable=roster`),
            espnFetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/teams/${home}?enable=roster`)
        ]);
        const awayData = (await awayRes.json()).team;
        const homeData = (await homeRes.json()).team;
        const awayAbbrev = awayData.abbreviation;
        const homeAbbrev = homeData.abbreviation;

        const processTeam = async (teamInfo, isHome, opponentAbbrev) => {
            const athletes = teamInfo.athletes || [];
            const teamPrefix = isHome ? "2" : "1";

            // Filter out injured players
            const active = athletes.filter(ath => {
                if (ath.injuries && ath.injuries.length > 0) {
                    return !ath.injuries.some(i => ['out', 'injured reserve'].includes(i.status.toLowerCase()));
                }
                return true;
            });

            // Fetch real stats for all active players (batch in groups of 5)
            const processedPlayers = [];
            for (let i = 0; i < active.length; i += 5) {
                const batch = active.slice(i, i + 5);
                const results = await Promise.all(batch.map(async (ath) => {
                    const athleteId = ath.id;
                    let jerseyStr = ath.jersey || "00";
                    if (jerseyStr.length === 1) jerseyStr = "0" + jerseyStr;

                    const playerData = await fetchPlayerStats(athleteId);
                    if (!playerData) return null;

                    const { season, lastSeason, lastSeasonLabel, career } = parseSeasonAndCareer(playerData.statsData);
                    const { last5, lastGame, lastVsOpp, last5Raw } = parseLast5AndLastGame(playerData.logData, opponentAbbrev);

                    const bio = parseBio(playerData.bioData, ath);

                    // Whichever averages tier is live — this season once there's a
                    // sample, last season before that (so game one still works).
                    const baseline = season || lastSeason;
                    const hasAverages = !!baseline && (baseline.GP || 0) >= MIN_SEASON_GP;

                    // A rookie has no averages in either tier, but school and draft
                    // year are exactly what you want on a debut, so let them through
                    // for a bio lower-third. A California tie is its own story and
                    // would otherwise be dropped before it's ever checked — a local
                    // kid on a two-way deal is precisely the case it's for.
                    // Anyone else without numbers is noise.
                    if (!hasAverages && !bio.isRookie && !californiaTie(bio)) return null;

                    const storylines = buildStorylines({
                        season, lastSeason, lastSeasonLabel, career,
                        last5, last5Games: (last5Raw || []).length, lastGame, lastVsOpp,
                        teamPrefix, jersey: jerseyStr, bio
                    });

                    if (storylines.length === 0) return null;

                    return {
                        name: ath.fullName,
                        jersey: ath.jersey || "00",
                        storylines
                    };
                }));
                results.forEach(r => { if (r) processedPlayers.push(r); });
            }

            return { team: teamInfo.displayName, color: teamInfo.color || "333333", isHome, players: processedPlayers };
        };

        // Away team's opponent is the home team, and vice versa
        const [awayTeam, homeTeam] = await Promise.all([
            processTeam(awayData, false, homeAbbrev),
            processTeam(homeData, true, awayAbbrev)
        ]);
        res.json({ teams: [awayTeam, homeTeam] });
    } catch (error) {
        console.error("Error processing pregame:", error);
        console.error("Failed to process pregame:", errorDetail(error));
        res.status(500).json({ error: "Failed to process pregame", detail: errorDetail(error) });
    }
});

app.get('/api/games', async (req, res) => {
    try {
        const url = `https://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/scoreboard`;
        const response = await espnFetch(url);
        const data = await response.json();
        
        const games = data.events.map(event => ({
            id: event.id,
            name: event.name,
            shortName: event.shortName,
            status: event.status.type.shortDetail
        }));
        
        res.json(games);
    } catch (error) {
        console.error("Error fetching scoreboard:", error);
        console.error("Failed to fetch games:", errorDetail(error));
        res.status(500).json({ error: "Failed to fetch games", detail: errorDetail(error) });
    }
});

app.get('/api/game/:id', async (req, res) => {
    try {
        const gameId = req.params.id;
        const url = `https://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/summary?event=${gameId}`;
        const response = await espnFetch(url);
        const data = await response.json();

        const competition = data.header?.competitions?.[0];
        const competitors = competition?.competitors || [];
        
        // --- GRAB LIVE GAME SCORE & CLOCK ---
        const statusDetail = competition?.status?.type?.shortDetail || "Unknown Status";
        const homeTeamObj = competitors.find(c => c.homeAway === 'home');
        const awayTeamObj = competitors.find(c => c.homeAway === 'away');
        
        const gameInfo = {
            status: statusDetail,
            homeScore: homeTeamObj?.score || "0",
            awayScore: awayTeamObj?.score || "0",
            homeAbbrev: homeTeamObj?.team?.abbreviation || "HOME",
            awayAbbrev: awayTeamObj?.team?.abbreviation || "AWAY"
        };

        const homeTeamId = homeTeamObj?.id;
        const processedTeams = [];
        const playerGroups = data.boxscore?.players || [];

        // Collect all athlete IDs and fetch season averages (cached after first call)
        const allAthleteIds = [];
        for (const tg of playerGroups) {
            for (const sd of (tg.statistics || [])) {
                for (const ath of (sd.athletes || [])) {
                    if (ath.athlete?.id) allAthleteIds.push(ath.athlete.id);
                }
            }
        }
        const seasonAvgs = await fetchSeasonAverages(allAthleteIds);

        for (const teamGroup of playerGroups) {
            const teamId = teamGroup.team.id;
            const teamName = teamGroup.team.displayName;
            const teamColor = teamGroup.team.color || "333333";
            const isHome = teamId === homeTeamId;
            
            const processedPlayers = [];
            const statsList = teamGroup.statistics || [];
            
            if (statsList.length > 0) {
                const statsData = statsList[0];
                const names = statsData.names; 
                const athletes = statsData.athletes;

                const idx = {
                    PTS: findStatIndex(names, "PTS"),
                    REBS: findStatIndex(names, "REB"),
                    ASSTS: findStatIndex(names, "AST"),
                    BLKS: findStatIndex(names, "BLK"),
                    STLS: findStatIndex(names, "STL"),
                    TO: findStatIndex(names, "TO"),
                    "3-PT FG": findStatIndex(names, "3PT"),
                    FG: findStatIndex(names, "FG"),
                    FT: findStatIndex(names, "FT"),
                    MINS: findStatIndex(names, "MIN"),
                    "OFF REBS": findStatIndex(names, "OREB")
                };

                for (const ath of athletes) {
                    const name = ath.athlete.displayName;
                    const jersey = ath.athlete.jersey || "00";
                    const raw = ath.stats;

                    // --- CALCULATE PLAYER CODE ---
                    let jNum = parseInt(jersey);
                    if (isNaN(jNum)) jNum = 0; // Handle missing or weird jerseys
                    const playerCode = (isHome ? 200 : 100) + jNum;

                    const getVal = (key) => {
                        const i = idx[key];
                        if (i === -1 || !raw[i]) return 0;
                        let val = raw[i];
                        if (val.includes('-')) val = val.split('-')[0];
                        return parseInt(val) || 0;
                    };

                    const getStr = (key) => {
                         const i = idx[key];
                         return (i !== -1 && raw[i]) ? raw[i] : "0";
                    };

                    const pStats = {
                        PTS: getVal("PTS"),
                        REBS: getVal("REBS"),
                        ASSTS: getVal("ASSTS"),
                        BLKS: getVal("BLKS"),
                        STLS: getVal("STLS"),
                        TO: getVal("TO"),
                        "3-PT FG": getVal("3-PT FG"),
                        FG: getVal("FG"),
                        FT: getVal("FT"),
                        MINS: getVal("MINS"),
                        "OFF REBS": getVal("OFF REBS")
                    };
                    
                    const displayStats = {
                        ...pStats,
                        "FG": getStr("FG"),
                        "FT": getStr("FT"),
                        "3-PT FG": getStr("3-PT FG")
                    };

                    const topMatches = getTopMatches(pStats);

                    // SEASON/TONIGHT matches — compare tonight's stats to season avg
                    const athleteId = ath.athlete.id;
                    const seasonAvg = seasonAvgs[athleteId];
                    const seasonTonightMatches = getSeasonTonightMatches(pStats, seasonAvg);

                    // Combine: regular matches first, then season/tonight
                    const allMatches = [...topMatches, ...seasonTonightMatches];

                    if (allMatches.length > 0 || pStats.PTS >= 10) {
                        processedPlayers.push({
                            name: name,
                            jersey: jersey,
                            playerCode: playerCode,
                            statsSummary: getDynamicStatString(displayStats, topMatches),
                            matches: allMatches
                        });
                    }
                }
            }
            processedTeams.push({ 
                team: teamName, 
                color: teamColor, 
                isHome: isHome,
                players: processedPlayers 
            });
        }

        // Return gameInfo along with the teams
        res.json({ gameInfo: gameInfo, teams: processedTeams });

    } catch (error) {
        console.error("Error processing game:", error);
        console.error("Failed to process game:", errorDetail(error));
        res.status(500).json({ error: "Failed to process game", detail: errorDetail(error) });
    }
});

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});
