import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.APISPORTS_KEY;
const API_BASE = "https://v3.football.api-sports.io";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, "public")));

const cache = new Map();
const TTL = 15 * 60 * 1000;
async function api(pathAndQuery) {
  if (!API_KEY) throw new Error("Missing APISPORTS_KEY. Add your API-Football key to the environment variables.");
  const key = pathAndQuery;
  const old = cache.get(key);
  if (old && Date.now() - old.time < TTL) return old.data;
  const res = await fetch(`${API_BASE}${pathAndQuery}`, {
    headers: { "x-apisports-key": API_KEY }
  });
  if (!res.ok) throw new Error(`Football data provider returned HTTP ${res.status}`);
  const data = await res.json();
  if (data.errors && Object.keys(data.errors).length) throw new Error(JSON.stringify(data.errors));
  cache.set(key, { time: Date.now(), data: data.response });
  if (!Array.isArray(data.response)) {
  throw new Error("Unexpected API response: " + JSON.stringify(data));
}
return data.response;
}
const n = x => Number.isFinite(Number(x)) ? Number(x) : 0;
const avg = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : null;
function poisson(k,l) { let f=1; for(let i=2;i<=k;i++)f*=i; return Math.exp(-l)*Math.pow(l,k)/f; }
function estimate(home, away) {
  if (!Array.isArray(home) || !Array.isArray(away)) return null;
  if (home.length < 4 || away.length < 4) return null;

  const avg = xs =>
    xs.length
      ? xs.reduce((s, x) => s + x, 0) / xs.length
      : null;

  const overall = (team, key) =>
    avg(team.map(x => x[key]).filter(Number.isFinite));

  const venueAverage = (team, venue, key) => {
    const selected = team.filter(x => x.venue === venue);
    const values = selected.map(x => x[key]).filter(Number.isFinite);

    const allAverage = overall(team, key);
    const venueAverageValue = avg(values);

    if (venueAverageValue === null) return allAverage;

    // Shrink small venue samples towards overall performance.
    const weight = values.length / (values.length + 4);

    return (
      weight * venueAverageValue +
      (1 - weight) * allAverage
    );
  };

  // Home team's home performance.
  const homeAttack = venueAverage(home, "home", "gf");
  const homeDefense = venueAverage(home, "home", "ga");

  // Away team's away performance.
  const awayAttack = venueAverage(away, "away", "gf");
  const awayDefense = venueAverage(away, "away", "ga");

  const hFor = overall(home, "gf");
  const hAgainst = overall(home, "ga");
  const aFor = overall(away, "gf");
  const aAgainst = overall(away, "ga");

  if (
    [homeAttack, homeDefense, awayAttack, awayDefense,
     hFor, hAgainst, aFor, aAgainst]
      .some(x => x === null || !Number.isFinite(x))
  ) return null;

  const form = xs =>
    avg(xs.map(x => x.pts).filter(Number.isFinite)) ?? 1;

  const homeForm = form(home);
  const awayForm = form(away);

  // Blend venue-specific and overall attacking/defensive records.
  let lambdaHome =
    (homeAttack * 0.55 + awayDefense * 0.45);

  let lambdaAway =
    (awayAttack * 0.55 + homeDefense * 0.45);

  // Moderate home advantage and form adjustment.
  lambdaHome *= 1.08;
  lambdaHome *= 1 + 0.04 * (homeForm - 1);

  lambdaAway *= 1 + 0.04 * (awayForm - 1);

  lambdaHome = Math.max(0.25, Math.min(3.2, lambdaHome));
  lambdaAway = Math.max(0.25, Math.min(3.2, lambdaAway));

  let H = 0, D = 0, A = 0;
  let O15 = 0, O25 = 0, O35 = 0, BTTS = 0;

  const scores = [];

  for (let h = 0; h <= 10; h++) {
    for (let a = 0; a <= 10; a++) {
      const p = poisson(h, lambdaHome) * poisson(a, lambdaAway);

      scores.push({ score: `${h}-${a}`, p });

      if (h > a) H += p;
      else if (h === a) D += p;
      else A += p;

      if (h + a >= 2) O15 += p;
      if (h + a >= 3) O25 += p;
      if (h + a >= 4) O35 += p;

      if (h > 0 && a > 0) BTTS += p;
    }
  }

  // Normalize probabilities to account for the finite score grid.
  const total = H + D + A;
  if (!total) return null;

  H /= total;
  D /= total;
  A /= total;
  O15 /= total;
  O25 /= total;
  O35 /= total;
  BTTS /= total;

  scores.forEach(s => s.p /= total);
  scores.sort((x, y) => y.p - x.p);

  return {
    lambdaHome,
    lambdaAway,
    homeWin: H,
    draw: D,
    awayWin: A,
    over15: O15,
    over25: O25,
    over35: O35,
    under25: 1 - O25,
    bttsYes: BTTS,
    bttsNo: 1 - BTTS,
    doubleChance1X: H + D,
    doubleChanceX2: A + D,
    doubleChance12: H + A,
    bestScore: {
      p: scores[0].p,
      s: scores[0].score
    },
    topScores: scores.slice(0, 3)
  };
}
async function footballDataMatches(params = {}) {
  const token = process.env.FOOTBALL_DATA_TOKEN;

  if (!token) {
    throw new Error("Football-data.org token is missing");
  }

  const query = new URLSearchParams();

  if (params.dateFrom) query.set("dateFrom", params.dateFrom);
  if (params.dateTo) query.set("dateTo", params.dateTo);
  
  if (params.status) query.set("status", params.status);

  const url = `https://api.football-data.org/v4/teams/${params.team}/matches?${query}`;

  const response = await fetch(url, {
    headers: {
      "X-Auth-Token": token
    }
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data.message || `Football-data.org error: ${response.status}`
    );
  }

  return data.matches || [];
}
js async function teamRecent(teamId, season) {   const results = [];   const seen = new Set();    const formatDate = d => d.toISOString().slice(0, 10);    const today = new Date();   let rangeEnd = new Date(today);   let daysBack = 0;    // Search backwards in 10-day periods, up to 30 days.   while (results.length < 10 && daysBack < 30) {     const rangeStart = new Date(rangeEnd);     rangeStart.setUTCDate(rangeStart.getUTCDate() - 9);      const matches = await footballDataMatches({       team: teamId,       dateFrom: formatDate(rangeStart),       dateTo: formatDate(rangeEnd)     });      for (const m of matches) {       if (         m.status !== "FINISHED" ||         m.score?.fullTime?.home == null ||         m.score?.fullTime?.away == null       ) continue;        if (seen.has(m.id)) continue;       seen.add(m.id);        const isHome = m.homeTeam.id === Number(teamId);        const gf = n(         isHome ? m.score.fullTime.home : m.score.fullTime.away       );        const ga = n(         isHome ? m.score.fullTime.away : m.score.fullTime.home       );        results.push({         gf,         ga,         pts: gf > ga ? 3 : gf === ga ? 1 : 0,         venue: isHome ? "home" : "away"       });     }      daysBack += 10;      const nextEnd = new Date(rangeStart);     nextEnd.setUTCDate(nextEnd.getUTCDate() - 1);     rangeEnd = nextEnd;   }    return results.slice(0, 10); } 
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let i=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)}, async()=>{
    while(true){const j=i++; if(j>=items.length)break; try{out[j]=await fn(items[j]);}catch(e){out[j]={error:e.message};}}
  }));
  return out;
}
app.get("/api/health", (_req,res)=>res.json({ok:true,configured:Boolean(API_KEY)}));
app.get("/api/fixtures", async (req,res)=>{
  try {
    const date=req.query.date;
    if(!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({error:"Use date=YYYY-MM-DD"});
    const rows = await api(`/fixtures?date=${date}`);
    const fixtures=rows.map(f=>({
      id:f.fixture.id,date:f.fixture.date, timestamp:f.fixture.timestamp,
      status:f.fixture.status.short, venue:f.fixture.venue?.name||"",
      league:f.league.name,country:f.league.country,season:f.league.season,
      leagueId:f.league.id,
      home:{id:f.teams.home.id,name:f.teams.home.name,logo:f.teams.home.logo},
      away:{id:f.teams.away.id,name:f.teams.away.name,logo:f.teams.away.logo},
      goals:f.goals
    }));
    res.json({date,count:fixtures.length,fixtures});
  } catch(e){res.status(502).json({error:e.message});}
});
app.get("/api/analyse", async (req,res)=>{
  try {
    const date=req.query.date;
    if(!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({error:"Use date=YYYY-MM-DD"});
    const fixtureData = await api(`/fixtures?date=${date}`);
const fixtures = Array.isArray(fixtureData)
  ? fixtureData
  : Array.isArray(fixtureData?.fixtures)
    ? fixtureData.fixtures
    : [];
    const scheduled=fixtures.filter(f=>["NS","TBD"].includes(f.fixture.status.short));
    const selected=scheduled.slice(0,Math.min(60,Math.max(1,n(req.query.limit)||30)));
    const analysed=await mapLimit(selected,3,async f=>{
      const [home,away]=await Promise.all([teamRecent(f.teams.home.id,f.league.season),teamRecent(f.teams.away.id,f.league.season)]);
      const prediction=estimate(home,away);
      return {id:f.fixture.id,league:f.league.name,country:f.league.country,kickoff:f.fixture.date,
        home:f.teams.home.name,away:f.teams.away.name,homeForm:home.length,awayForm:away.length,
        prediction,missing:!prediction};
    });
    const good=analysed.filter(x=>x.prediction);
    const rank=(a,b)=>b.p-a.p;
    const markets=good.map(m=>({match:m,markets:[
      {name:"Over 1.5 goals",p:m.prediction.over15},
      {name:"Double chance 1X",p:m.prediction.doubleChance1X},
      {name:"Double chance X2",p:m.prediction.doubleChanceX2},
      {name:"Over 2.5 goals",p:m.prediction.over25},
      {name:"BTTS — Yes",p:m.prediction.bttsYes},
      {name:"Home win",p:m.prediction.homeWin},
      {name:"Away win",p:m.prediction.awayWin},
      {name:"Under 2.5 goals",p:m.prediction.under25}
    ]}));
    const bestPicks=markets.flatMap(x=>x.markets.map(m=>({...m,fixture:x.match})));
    const dedupe=(arr)=>{const seen=new Set();return arr.filter(x=>{const k=x.fixture.id+":"+x.name;if(seen.has(k))return false;seen.add(k);return true;});};
    const conservative=dedupe(bestPicks.filter(x=>x.p>=.72).sort(rank)).slice(0,5);
    const balanced=dedupe(bestPicks.filter(x=>x.p>=.55&&x.p<.72).sort(rank)).slice(0,10);
    const high=dedupe(bestPicks.filter(x=>x.p>=.20&&x.p<.55).sort((a,b)=>b.p-a.p)).slice(0,10);
    res.json({date,fixturesFound:fixtures.length,scanned:selected.length,analysed:good.length,failed:analysed.length-good.length,
      conservative,balanced,high,matches:analysed});
  } catch(e){res.status(502).json({error:e.message});}
});
app.get("/api/football-data-history", async (req, res) => {
  try {
    const teamId = req.query.team || "64";

    const today = new Date();
    const from = new Date();
    from.setDate(from.getDate() - 9);

    const formatDate = d => d.toISOString().slice(0, 10);

    const matches = await footballDataMatches({
      team: teamId,
      dateFrom: formatDate(from),
      dateTo: formatDate(today)
    });

    const completed = matches
      .filter(m => m.status === "FINISHED")
      .slice(-10)
      .map(m => ({
        homeTeam: m.homeTeam.name,
        awayTeam: m.awayTeam.name,
        homeGoals: m.score.fullTime.home,
        awayGoals: m.score.fullTime.away,
        date: m.utcDate
      }));

    res.json({
      success: true,
      teamId,
      matchesFound: matches.length,
      completedMatches: completed
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
app.get("/api/football-data-test", async (_req, res) => {
  try {
    const token = process.env.FOOTBALL_DATA_TOKEN;

    if (!token) {
      return res.status(500).json({
        success: false,
        message: "Football data token is missing"
      });
    }

    const response = await fetch(
      "https://api.football-data.org/v4/competitions",
      {
        headers: {
          "X-Auth-Token": token
        }
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        success: false,
        error: data
      });
    }

    res.json({
      success: true,
      message: "Football-data.org connected successfully!",
      competitionsAvailable: data.competitions?.length || 0,
      competitions: data.competitions?.map(c => ({
  name: c.name,
  code: c.code,
  id: c.id
})) || []
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
app.get("/api/football-data-premier-league", async (req, res) => {
  try {
    const token = process.env.FOOTBALL_DATA_TOKEN;
    const date = req.query.date || "2026-11-30";

    const response = await fetch(
      `https://api.football-data.org/v4/competitions/PL/matches?dateFrom=${date}&dateTo=${date}`,
      {
        headers: {
          "X-Auth-Token": token
        }
      }
    );

    const data = await response.json();

    res.status(response.status).json({
      success: response.ok,
      totalFixtures: data.matches?.length || 0,
      fixtures: (data.matches || []).map(match => ({
        homeTeam: match.homeTeam?.name,
        awayTeam: match.awayTeam?.name,
        date: match.utcDate,
        status: match.status
      })),
      error: data.message || null
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
app.get("/api/football-data-fixtures", async (req, res) => {
  try {
    const token = process.env.FOOTBALL_DATA_TOKEN;

    if (!token) {
      return res.status(500).json({
        success: false,
        message: "Football data token is missing"
      });
    }

    const date = req.query.date ||
      new Date().toISOString().slice(0, 10);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({
        success: false,
        message: "Use date format YYYY-MM-DD"
      });
    }

    const response = await fetch(
      `https://api.football-data.org/v4/matches?dateFrom=${date}&dateTo=${date}`,
      {
        headers: {
          "X-Auth-Token": token
        }
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        success: false,
        error: data
      });
    }

    res.json({
      success: true,
      date,
      totalFixtures: data.matches?.length || 0,
      fixtures: (data.matches || []).map(match => ({
        competition: match.competition?.name,
        homeTeam: match.homeTeam?.name,
        awayTeam: match.awayTeam?.name,
        date: match.utcDate,
        status: match.status
      }))
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
const fixtureCache = new Map();
const CACHE_DURATION = 60 * 60 * 1000;
app.get("/api/scan-fixtures", async (req, res) => {   try {     const token = process.env.FOOTBALL_DATA_TOKEN;      if (!token) {       return res.status(500).json({         success: false,         error: "Football-data.org token is missing"       });     }      const date = req.query.date ||       new Date().toISOString().slice(0, 10);      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {       return res.status(400).json({         success: false,         error: "Use date format YYYY-MM-DD"       });     }      const startDate = new Date(`${date}T00:00:00Z`);      if (Number.isNaN(startDate.getTime()) ||         startDate.toISOString().slice(0, 10) !== date) {       return res.status(400).json({         success: false,         error: "Invalid calendar date"       });     }      const endDate = new Date(startDate);     endDate.setUTCDate(endDate.getUTCDate() + 6);      const dateTo = endDate.toISOString().slice(0, 10);      const competitionGroups = {       1: [         { name: "Premier League", code: "PL" },         { name: "English Championship", code: "ELC" },         { name: "Bundesliga", code: "BL1" }       ],       2: [         { name: "Italian Serie A", code: "SA" },         { name: "Ligue 1", code: "FL1" },         { name: "Primera Division", code: "PD" }       ],       3: [         { name: "UEFA Champions League", code: "CL" },         { name: "Eredivisie", code: "DED" },         { name: "Primeira Liga", code: "PPL" }       ],       4: [         { name: "Brazilian Serie A", code: "BSA" },         { name: "Copa Libertadores", code: "CLI" },         { name: "European Championship", code: "EC" },         { name: "FIFA World Cup", code: "WC" }       ]     };      const groupNumber = Number(req.query.group || 1);     const competitions = competitionGroups[groupNumber];      if (!competitions) {       return res.status(400).json({         success: false,         error: "Choose group 1, 2, 3 or 4"       });     }      const cacheKey = `${date}-${dateTo}-group-${groupNumber}`;     const cached = fixtureCache.get(cacheKey);      if (cached &&         Date.now() - cached.timestamp < CACHE_DURATION) {       return res.json({         ...cached.data,         cached: true,         message: "Showing saved results from the last hour"       });     }      const fixtures = [];     const errors = [];      for (const competition of competitions) {       try {         const url =           `https://api.football-data.org/v4/competitions/${competition.code}/matches` +           `?dateFrom=${date}&dateTo=${dateTo}`;          const response = await fetch(url, {           headers: {             "X-Auth-Token": token           }         });          const data = await response.json();          if (!response.ok) {           errors.push({             competition: competition.name,             error: data.message || `HTTP ${response.status}`           });           continue;         }          for (const match of (data.matches || [])) {           fixtures.push({             id: match.id,             competition: competition.name,             competitionCode: competition.code,             homeTeam: match.homeTeam?.name,             awayTeam: match.awayTeam?.name,             homeTeamId: match.homeTeam?.id,             awayTeamId: match.awayTeam?.id,             date: match.utcDate,             status: match.status           });         }        } catch (error) {         errors.push({           competition: competition.name,           error: error.message         });       }     }      const result = {       success: true,       date,       dateTo,       daysCovered: 7,       group: groupNumber,       groupsAvailable: 4,       competitionsChecked: competitions.length,       totalFixtures: fixtures.length,       scheduledFixtures: fixtures.filter(         f => ["TIMED", "SCHEDULED"].includes(f.status)       ).length,       fixtures,       errors     };      if (errors.length === 0) {       fixtureCache.set(cacheKey, {         timestamp: Date.now(),         data: result       });     }      res.json({       ...result,       cached: false     });    } catch (error) {     res.status(500).json({       success: false,       error: error.message     });   } }); 
app.get("/api/analyse-match", async (req, res) => {
  try {
    const homeTeamId = Number(req.query.homeTeamId);
    const awayTeamId = Number(req.query.awayTeamId);

    if (!Number.isInteger(homeTeamId) || homeTeamId <= 0 ||
        !Number.isInteger(awayTeamId) || awayTeamId <= 0) {
      return res.status(400).json({
        success: false,
        error: "Valid home and away team IDs are required."
      });
    }

    if (homeTeamId === awayTeamId) {
      return res.status(400).json({
        success: false,
        error: "The two teams must be different."
      });
    }

    const [homeForm, awayForm] = await Promise.all([
      teamRecent(homeTeamId),
      teamRecent(awayTeamId)
    ]);

    if (!homeForm.length || !awayForm.length) {
      return res.status(422).json({
        success: false,
        error: "Not enough recent match data to analyse both teams."
      });
    }

    const prediction = estimate(homeForm, awayForm);

    const markets = [
      { name: "Home win", probability: prediction.homeWin },
      { name: "Draw", probability: prediction.draw },
      { name: "Away win", probability: prediction.awayWin },
      { name: "Over 1.5 goals", probability: prediction.over15 },
      { name: "Over 2.5 goals", probability: prediction.over25 },
      { name: "Over 3.5 goals", probability: prediction.over35 },
      { name: "Under 2.5 goals", probability: prediction.under25 },
      { name: "Both teams to score — Yes", probability: prediction.bttsYes },
      { name: "Both teams to score — No", probability: prediction.bttsNo },
      { name: "Double chance — Home or Draw", probability: prediction.doubleChance1X },
      { name: "Double chance — Away or Draw", probability: prediction.doubleChanceX2 },
      { name: "Double chance — Either team wins", probability: prediction.doubleChance12 }
    ];

    const conservative = markets.filter(m => m.probability >= 0.72);
    const balanced = markets.filter(m => m.probability >= 0.55 && m.probability < 0.72);
    const higherRisk = markets.filter(m => m.probability >= 0.20 && m.probability < 0.55);

    res.json({
      success: true,
      homeForm,
      awayForm,
      prediction,
      categories: {
        conservative,
        balanced,
        higherRisk
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
app.get("*", (_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
export default app;
