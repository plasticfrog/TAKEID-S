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

// --- THRESHOLDS ---
const THRESHOLDS = {
    "PTS": 8, "REBS": 5, "ASSTS": 4,
    "BLKS": 2, "STLS": 2, "3-PT FG": 3,
    "FG": 4, "FT": 4, "TO": 4, "MINS": 20,
    "OFF REBS": 4
};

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
                const res = await fetch(`https://site.web.api.espn.com/apis/common/v3/sports/basketball/${LEAGUE}/athletes/${id}/stats`);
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

        const hasAll = item.required.every(req => notable.has(req));
        if (hasAll) {
            matches.push({
                id: item.id,
                category: item.category,
                score: item.required.length, 
                required: item.required
            });
        }
    });

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 3);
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
    // These are skipped by scoreCategories (source: null) so they can never emit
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
            fetch(`${base}/stats`),
            fetch(`${base}/gamelog`),
            // College only lives on the athlete root — the roster payload returns
            // an empty college object. Failing this shouldn't lose the player.
            fetch(base).catch(() => null)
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

// --- PREGAME: SCORE CATEGORIES FOR A PLAYER ---
function scoreCategories(season, lastSeason, career, last5, lastGame, lastVsOpp, teamPrefix, jersey, bio) {
    // `ref` is the player's own baseline — this season once there's a sample,
    // otherwise last season. Everything that asks "is this better than usual?"
    // compares against it.
    const ref = season || lastSeason;
    const refLabel = season ? "Season" : "Last Season";
    // No early return on a missing `ref`: a rookie has no averages anywhere, and
    // the bio line below is the only thing there is to say about them. Every stat
    // category skips on its own because its source is null.

    // How impressive a stat value is (used for base scoring)
    // Percentage stats score LOWER — they're easy for everyone to hit and
    // shouldn't dominate category selection. Counting stats (pts/reb/ast) are
    // what make a graphic interesting.
    const impressive = {
        PTS: [{ min: 25, s: 3 }, { min: 18, s: 2 }, { min: 12, s: 1 }],
        REB: [{ min: 10, s: 3 }, { min: 7, s: 2 }, { min: 5, s: 1 }],
        AST: [{ min: 8, s: 3 }, { min: 5, s: 2 }, { min: 3, s: 1 }],
        STL: [{ min: 2, s: 3 }, { min: 1.3, s: 2 }, { min: 0.8, s: 1 }],
        BLK: [{ min: 2, s: 3 }, { min: 1.2, s: 2 }, { min: 0.7, s: 1 }],
        "FG%": [{ min: 55, s: 2 }, { min: 50, s: 1 }],
        "3P%": [{ min: 42, s: 2 }, { min: 38, s: 1 }],
        "FT%": [{ min: 90, s: 2 }, { min: 85, s: 1 }],
        MIN: [{ min: 34, s: 2 }, { min: 28, s: 1 }],
        TO: [{ min: 0, s: 0 }],
        FG: [{ min: 10, s: 3 }, { min: 7, s: 2 }, { min: 4, s: 1 }],
        "3PT": [{ min: 4, s: 3 }, { min: 3, s: 2 }, { min: 2, s: 1 }],
        FT: [{ min: 8, s: 3 }, { min: 5, s: 2 }, { min: 3, s: 1 }],
    };

    // Stats that are percentages — categories with ONLY these are less useful
    const PCT_STATS = new Set(["FG%", "3P%", "FT%"]);

    // Turnovers are the one stat where a smaller number is the better game
    const LOWER_IS_BETTER = new Set(["TO"]);

    // Did `val` beat the player's own baseline for this stat?
    function beatsRef(statName, val, refVal) {
        return LOWER_IS_BETTER.has(statName) ? val < refVal : val > refVal;
    }

    function statScore(statName, value, sourcePts) {
        // Percentage stats are ONLY impressive if the player has real volume.
        // A bench guy going 2/2 (100% FG) isn't interesting — need at least 10 pts to care about shooting %
        if (PCT_STATS.has(statName) && sourcePts < 10) return 0;
        const tiers = impressive[statName];
        if (!tiers) return 0;
        for (const t of tiers) { if (value >= t.min) return t.s; }
        return 0;
    }

    function v(source, statName) { return (source && source[statName]) || 0; }

    function fmt(statName, value) {
        if (statName.includes('%')) return `${value}%`;
        return `${value}`;
    }

    const scored = [];

    // Parsed data, keyed by the `source` name on each playbook category
    const SOURCES = { season, lastSeason, career, last5, lastGame, lastVsOpp };

    // <team><page><jersey><suffix> — see the Take ID shape note on PREGAME_CATEGORIES
    const codeFor = (cat) => `${teamPrefix}${cat.page}${jersey}${cat.suffix}`;

    for (const cat of PREGAME_CATEGORIES) {
        // Bio categories always available as fallback. x04__04 is the flagged default.
        if (cat.source === "bio") {
            scored.push({
                ...cat,
                score: cat.suffix === preferredBioSuffix(bio) ? 0.6 : 0.5,
                code: codeFor(cat),
                desc: bioDesc(cat.title, bio)
            });
            continue;
        }

        // Playbook reference entries have no data source yet — never score them,
        // so we can't emit an ID backed by numbers we haven't fetched.
        if (!cat.source) continue;

        const source = SOURCES[cat.source];
        if (!source) continue;

        // --- BASE SCORE: how impressive are the raw stat values ---
        let score = 0;
        const descParts = [];
        const sourcePts = v(source, 'PTS'); // Volume check — % stats only matter if real scoring

        for (const st of cat.stats) {
            const val = v(source, st);
            score += statScore(st, val, sourcePts);
            descParts.push(`${fmt(st, val)} ${st.toLowerCase()}`);
        }

        // Penalize categories where ALL stats are percentages (e.g. fg%/ft%/3-pt%)
        // These are boring — most players hit decent percentages. Prefer pts/reb/ast.
        const countingStats = cat.stats.filter(s => !PCT_STATS.has(s));
        if (countingStats.length === 0 && cat.stats.length > 0) {
            score = Math.floor(score * 0.3); // Heavy penalty — percentage-only categories rarely interesting
        }

        // Save the raw base score BEFORE any bonuses — this is the "are these stats actually good?" check
        const baseScore = score;

        // --- DEVIATION BONUS for L5/Last Game/Career (compared to season) ---
        // Season categories get NO comparison bonus — they're just fallback numbers
        // Only apply deviation bonus if the base stats are already at least somewhat notable
        if (cat.group !== "Season" && cat.group !== "Last Season" && cat.group !== "Bio" && cat.group !== "Last vs Opp" && baseScore >= 2) {
            let devBonus = 0;
            for (const st of cat.stats) {
                const srcVal = v(source, st);
                const refVal = v(ref, st);
                if (refVal === 0) continue;

                // Only reward beating the baseline. A line well BELOW a player's
                // own average deviates just as far, but it isn't a pregame
                // highlight — it used to score like a career night.
                if (!beatsRef(st, srcVal, refVal)) continue;

                if (st.includes('%')) {
                    const diff = Math.abs(srcVal - refVal);
                    if (diff >= 5) devBonus += 2;
                    else if (diff >= 3) devBonus += 1;
                } else {
                    const pctChange = Math.abs((srcVal - refVal) / refVal);
                    if (pctChange >= 0.25) devBonus += 2;
                    else if (pctChange >= 0.15) devBonus += 1;
                }
            }
            score += devBonus;

            // Add the baseline comparison in desc ONLY if there's a notable gap
            if (devBonus > 0) {
                const compParts = cat.stats.map(st => `${fmt(st, v(ref, st))} ${st.toLowerCase()}`);
                descParts.push(`(${refLabel}: ${compParts.join(', ')})`);
            }
        }

        // --- SPECIAL: Last vs Opp — only show if the stat line is actually impressive ---
        if (cat.group === "Last vs Opp" && lastVsOpp) {
            if (baseScore >= 3) { // Need genuinely good stats (e.g. 15+ pts, or 10+ reb with other stats)
                score += 3;
            } else {
                score = 0; // Kill weak lines — "6 pts 0 ast" vs opponent isn't worth a graphic
            }
            if (score > 0 && lastVsOpp._opponent) {
                descParts.push(`(vs ${lastVsOpp._opponent})`);
            }
        }

        // --- SPECIAL: Last Game — only show if it was a standout performance ---
        if (cat.group === "Last Game") {
            const pts = v(lastGame, 'PTS');
            const reb = v(lastGame, 'REB');
            const ast = v(lastGame, 'AST');
            const refPts = v(ref, 'PTS');

            // A game well below the player's own scoring level isn't a pregame
            // highlight however far it deviates. Judged against the player, so a
            // 31-pt night from a 33-ppg scorer still clears it on the tiers below
            // — being near a high average is itself the story.
            const BELOW_OWN_LEVEL = 0.8;
            const offNight = refPts > 0 && pts < refPts * BELOW_OWN_LEVEL;

            if (offNight && pts < 25) {
                score = 0; // ...unless it was 25+ anyway, which always plays
            } else {
                if (pts >= 25) score += 3;
                else if (pts >= 20) score += 2;
                else if (pts >= 15 && (reb >= 7 || ast >= 7)) score += 2;
                else if (baseScore < 3) score = 0; // Kill weak lines — need real stats to show
                if (reb >= 10 || ast >= 10) score += 1;
            }

            if (score > 0 && lastGame._opponent) {
                descParts.push(`(vs ${lastGame._opponent})`);
            }
        }

        // --- SPECIAL: Career — boost if season significantly differs from career ---
        // Only meaningful for players with real career numbers (10+ pts career avg)
        if (cat.group === "Career") {
            let careerBonus = 0;
            const careerPts = v(career, 'PTS');
            if (careerPts >= 10) { // Only worth highlighting career stats for real contributors
                for (const st of cat.stats) {
                    if (PCT_STATS.has(st)) continue; // Don't bonus for percentage deviations
                    const careerVal = v(career, st);
                    const seasonVal = v(ref, st);
                    if (careerVal === 0) continue;
                    const diff = Math.abs((seasonVal - careerVal) / careerVal);
                    if (diff >= 0.30) careerBonus += 2; // Need BIG difference to justify career graphic
                    else if (diff >= 0.20) careerBonus += 1;
                }
            }
            score += careerBonus;
            if (careerBonus > 0) {
                const seasonParts = cat.stats.map(st => `${fmt(st, v(ref, st))} ${st.toLowerCase()}`);
                descParts.push(`(${season ? "This Season" : "Last Season"}: ${seasonParts.join(', ')})`);
            }
        }

        // --- SPECIAL: AST/TO ratio boost ---
        if (cat.stats.includes('AST') && cat.stats.includes('TO')) {
            const ast = v(source, 'AST');
            const to = v(source, 'TO');
            if (to > 0 && ast / to >= 2.5) score += 2;
        }

        // Season categories keep their natural score — no artificial penalty.
        // They'll only appear when higher-priority groups don't meet the quality bar.
        // Boost pts/reb/ast Season category slightly so it's the default fallback
        if ((cat.group === "Season" && cat.page === "00" && cat.suffix === "00") ||
            (cat.group === "Last Season" && cat.page === "01" && cat.suffix === "10")) {
            score += 0.5;
        }

        if (score > 0) {
            scored.push({
                ...cat, score,
                code: codeFor(cat),
                desc: descParts.join(' / ')
            });
        }
    }

    return scored;
}

// --- PREGAME: PICK BEST 2-3 CATEGORIES ---
// Priority: Last vs Opp > Last Game > Last 5 > Career > Season > Bio
function pickBestCategories(scoredCategories, bio) {
    if (scoredCategories.length === 0) return [];

    const groupPriority = { "Last vs Opp": 0, "Last Game": 1, "Last 5": 2, "Career": 3, "Season": 4, "Last Season": 4, "Bio": 5 };

    // Sort by score descending — the quality threshold in the pick logic
    // handles filtering out weak lines, so best stats float to the top
    scoredCategories.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        // Tiebreak: prefer higher-priority groups
        const pa = groupPriority[a.group] ?? 99;
        const pb = groupPriority[b.group] ?? 99;
        return pa - pb;
    });

    const picked = [];
    const usedGroups = new Set();

    // Groups that only fill leftover slots, never win one outright
    const FALLBACK_GROUPS = new Set(["Bio", "Season", "Last Season"]);

    // Only pick non-Season/non-Bio categories if the stats are genuinely impressive.
    // Bench players with weak numbers should just show Season averages + Bio.
    const MIN_QUALITY = 5; // Must have genuinely strong stats to justify L5/LastGame/Career/vsOpp

    // Prefer categories with counting stats (pts/reb/ast) over percentage-heavy ones
    function hasCounting(cat) {
        return cat.stats.some(s => !["FG%","3P%","FT%","MIN","TO"].includes(s));
    }

    // First pass: pick impressive non-Season categories (one per group, highest score first)
    // Prefer counting-stat categories over percentage-heavy ones
    for (const cat of scoredCategories) {
        if (picked.length >= 3) break;
        if (FALLBACK_GROUPS.has(cat.group)) continue;
        if (cat.score < MIN_QUALITY) continue;
        if (!hasCounting(cat)) continue; // Skip percentage-only categories in first pass
        if (!usedGroups.has(cat.group)) {
            picked.push(cat);
            usedGroups.add(cat.group);
        }
    }

    // Second pass: fill with more impressive categories (allow same group, allow % cats now).
    // Capped at 2 per group — three lines off one timeframe read as the same graphic
    // three times, and it crowds out the averages tier below.
    const MAX_PER_GROUP = 2;
    const groupCounts = {};
    picked.forEach(c => { groupCounts[c.group] = (groupCounts[c.group] || 0) + 1; });
    for (const cat of scoredCategories) {
        if (picked.length >= 3) break;
        if (picked.includes(cat)) continue;
        if (FALLBACK_GROUPS.has(cat.group)) continue;
        if (cat.score < MIN_QUALITY) continue;
        if ((groupCounts[cat.group] || 0) >= MAX_PER_GROUP) continue;
        picked.push(cat);
        groupCounts[cat.group] = (groupCounts[cat.group] || 0) + 1;
    }

    // Third pass: fill remaining with the averages tier — Season during the
    // season, Last Season before it. Only one of the two is ever scored.
    const seasonCats = scoredCategories.filter(c =>
        (c.group === "Season" || c.group === "Last Season") && !picked.includes(c));
    seasonCats.sort((a, b) => {
        // Prefer pts/reb/ast as the clean default: x00__00 for Season,
        // x01__10 for Last Season
        const isDefault = (c) => c.group === "Last Season"
            ? (c.page === "01" && c.suffix === "10")
            : (c.page === "00" && c.suffix === "00");
        const aDefault = isDefault(a);
        const bDefault = isDefault(b);
        if (aDefault !== bDefault) return aDefault ? -1 : 1;
        // Then prefer categories with counting stats over percentage ones
        const aC = hasCounting(a) ? 0 : 1;
        const bC = hasCounting(b) ? 0 : 1;
        if (aC !== bC) return aC - bC;
        return b.score - a.score;
    });
    for (const cat of seasonCats) {
        if (picked.length >= 3) break;
        picked.push(cat);
    }

    // Bio-only (a rookie before their first game): one line, not a pair of
    // near-identical bio variants.
    if (picked.length === 0) {
        const only = scoredCategories
            .filter(c => c.group === "Bio")
            .sort((a, b) => b.score - a.score)[0];
        return withCalifornia(only ? [only] : [], scoredCategories, bio);
    }

    // Fallback: if still under 2, add Bio
    while (picked.length < 2) {
        const fallbackBio = scoredCategories.find(c => c.group === "Bio" && !picked.includes(c));
        if (fallbackBio) picked.push(fallbackBio);
        else break;
    }

    return withCalifornia(picked.slice(0, 3), scoredCategories, bio);
}

// Append the California item as an extra slot beyond the usual three. Skipped
// when the picks already include that exact bio line, so it never doubles up.
function withCalifornia(chosen, scoredCategories, bio) {
    const out = chosen.map(c => ({ code: c.code, title: c.title, desc: c.desc }));

    const tie = californiaTie(bio);
    if (!tie) return out;

    const cat = scoredCategories.find(c =>
        c.group === "Bio" && c.page === "04" && c.suffix === tie.suffix);
    if (!cat || out.some(o => o.code === cat.code)) return out;

    out.push({
        code: cat.code,
        title: cat.title,
        desc: cat.desc,
        tag: tie.kind === "hometown" ? `From ${tie.detail}` : `Played at ${tie.detail}`
    });
    return out;
}

// --- API ENDPOINTS ---

// NEW: Endpoint to populate the 30 teams for the Pregame dropdown
app.get('/api/teams', async (req, res) => {
    try {
        const response = await fetch(`http://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/teams?limit=30`);
        const data = await response.json();
        const teams = data.sports[0].leagues[0].teams.map(t => ({ id: t.team.id, name: t.team.displayName, abbrev: t.team.abbreviation }));
        teams.sort((a, b) => a.name.localeCompare(b.name));
        res.json(teams);
    } catch (err) { 
        res.status(500).json({ error: "Failed to fetch teams" }); 
    }
});

// Endpoint to process the Pregame Matchup (real ESPN data)
app.get('/api/pregame', async (req, res) => {
    try {
        const { away, home } = req.query;
        if (!away || !home) return res.status(400).json({ error: "Missing teams" });

        // Fetch both rosters to get team abbreviations for opponent lookups
        const [awayRes, homeRes] = await Promise.all([
            fetch(`http://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/teams/${away}?enable=roster`),
            fetch(`http://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/teams/${home}?enable=roster`)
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

                    const { season, lastSeason, career } = parseSeasonAndCareer(playerData.statsData);
                    const { last5, lastGame, lastVsOpp } = parseLast5AndLastGame(playerData.logData, opponentAbbrev);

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

                    const scored = scoreCategories(season, lastSeason, career, last5, lastGame, lastVsOpp, teamPrefix, jerseyStr, bio);
                    const storylines = pickBestCategories(scored, bio);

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
        res.status(500).json({ error: "Failed to process pregame" });
    }
});

app.get('/api/games', async (req, res) => {
    try {
        const url = `http://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/scoreboard`;
        const response = await fetch(url);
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
        res.status(500).json({ error: "Failed to fetch games" });
    }
});

app.get('/api/game/:id', async (req, res) => {
    try {
        const gameId = req.params.id;
        const url = `http://site.api.espn.com/apis/site/v2/sports/basketball/${LEAGUE}/summary?event=${gameId}`;
        const response = await fetch(url);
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
        res.status(500).json({ error: "Failed to process game" });
    }
});

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});
