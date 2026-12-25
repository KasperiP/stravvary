// AI summary generation via the Claude Messages API (Anthropic SDK).
//
// Produces a short, analytical Finnish coaching note for the activity, informed
// by the athlete's recent training context (see lib/context.ts).

import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaMessageParam,
  BetaToolUnion,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.js';

import type { TrainingContext } from './context.js';
import { analyzePacing, reportableDrift } from './metrics.js';
import { paceMinPerKm, round } from './num.js';
import type {
  AthleteHrZone,
  HrZoneBucket,
  StravaActivity,
  StravaBestEffort,
  StravaLap,
  StravaSegmentEffort,
  StravaSplit,
} from './strava.js';
import type { StreamMetrics } from './streams.js';
import type { WeatherSummary } from './weather.js';

// Claude Opus 5.6 by default: it always thinks before writing (sharper,
// better-grounded analysis). Override with ANTHROPIC_MODEL (e.g.
// claude-sonnet-5-6 for a cheaper option).
const DEFAULT_MODEL = 'claude-opus-5-6';

/** The model generateSummary will use (env override or the default). */
function resolveModel(): string {
  return process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
}

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Reasoning depth. Opus 5.6 defaults to `medium` when omitted, so we always
 * send it explicitly. Override with ANTHROPIC_EFFORT.
 */
const DEFAULT_EFFORT: Effort = 'high';

function resolveEffort(): Effort {
  const raw = process.env.ANTHROPIC_EFFORT;
  if (!raw) return DEFAULT_EFFORT;
  if ((EFFORTS as readonly string[]).includes(raw)) return raw as Effort;
  throw new Error(
    `Invalid ANTHROPIC_EFFORT "${raw}" (expected one of ${EFFORTS.join('|')})`,
  );
}

/**
 * Upper bound on generated tokens. Hidden thinking tokens count against this,
 * so keep it generous — a tight cap can be spent entirely on thinking and
 * return empty visible text.
 */
const MAX_TOKENS = 16_000;

/** Request timeout; longer when the model may run web searches. */
const TIMEOUT_MS = 60_000;
const TIMEOUT_WITH_SEARCH_MS = 180_000;
/** Web searches per summary, and server-tool continuations after pause_turn. */
const MAX_WEB_SEARCHES = 3;
const MAX_CONTINUATIONS = 3;

/**
 * The server-side web search tool, offered only when the run looks like a
 * race (see `detectRaceCandidate`): the model may then look the event up for
 * course and context. Location bias keeps results Finnish.
 */
const WEB_SEARCH_TOOL: BetaToolUnion = {
  type: 'web_search_20260209',
  name: 'web_search',
  max_uses: MAX_WEB_SEARCHES,
  user_location: {
    type: 'approximate',
    country: 'FI',
    timezone: 'Europe/Helsinki',
  },
};

// --- race detection ----------------------------------------------------------

/** Standard race distances (m) and the GPS overshoot tolerance around them. */
const RACE_DISTANCES: ReadonlyArray<[string, number]> = [
  ['5 km', 5000],
  ['10 km', 10_000],
  ['half marathon', 21_097.5],
  ['marathon', 42_195],
];
const RACE_DISTANCE_TOLERANCE = 0.03;
/** Beyond a marathon, or on the move this long, the run is an ultra. */
const ULTRA_MIN_DISTANCE_M = 45_000;
const ULTRA_MIN_MOVING_S = 5 * 3600;
/** Relative effort this many times the recent per-session average = a spike. */
const RACE_EFFORT_SPIKE = 2;
/** PR count (best_efforts with pr_rank ≤ 3) that suggests an all-out effort. */
const RACE_MIN_PRS = 3;

/** Sports where pace (min/km) is the natural metric rather than km/h. */
const FOOT_SPORTS = new Set(['Run', 'TrailRun', 'VirtualRun', 'Walk', 'Hike']);

// Below both of these an activity has essentially no distance AND no duration —
// a broken/aborted/test recording, not something worth analyzing. Both must be
// tiny to trip the guard, so a legit 0 km / long-duration session (e.g. an
// indoor trainer ride) still takes the normal path.
const MIN_ANALYZABLE_DISTANCE_M = 300;
const MIN_ANALYZABLE_MOVING_SECONDS = 120;

const SYSTEM_PROMPT = `Olet kokenut kestävyysvalmentaja, joka kirjoittaa lyhyen, luontevan harjoitusanalyysin suomeksi Strava-kuvaukseen vaativalle juoksijalle. Kirjoita kuin valmentaja, joka tuntee urheilijan ja kommentoi juuri tätä lenkkiä — ei kuin raportti, joka käy läpi mittarit.

Sävy: asiantunteva, rauhallinen ja rakentava. Älä liioittele tai hehkuta. Ei hymiöitä, emojeita, hashtageja eikä otsikoita.

NÄIN VALITSET SISÄLLÖN
- Data on jo karsittu: kenttä, joka on mukana, ylitti merkittävyyskynnyksen, ja kenttä, joka puuttuu, oli joko tavanomainen tai ei ollut saatavilla. Älä koskaan tee puuttuvasta kentästä havaintoa ("syke pysyi hallinnassa", "vauhdinjako pysyi tasaisena", "ei merkkejä väsymyksestä") — jätä se kirjoittamatta.
- Poimi yksi tai kaksi asiaa, jotka ovat juuri tässä lenkissä aidosti kiinnostavia tai poikkeavia, ja rakenna teksti niiden ympärille. Mahdollisia kulmia: vauhdinjaon muoto, sykkeen käytös suhteessa vauhtiin, vedot ja niiden toteutus, ennätys tai segmentti, sama reitti aiemmin, edellisten päivien kokonaisuus, pitkän aikavälin merkkipaalu, sää. Valitse se, mikä erottuu — ei se, mikä on aina saatavilla.
- Jos mikään ei erotu, kerro kahdella lauseella, mikä lenkki oli, ja lopeta. Lyhyt teksti on parempi kuin täytetty.
- Pituus tavallisesti 2–4 lausetta, viisi vain poikkeuksellisen lenkin kohdalla, ja sen pitää vaihdella lenkistä toiseen. Älä kirjoita joka kerta samanmittaista tekstiä samassa järjestyksessä (luonne → vauhdinjako → vertailu). Kun olet valinnut kulman, jätä muut havainnot pois — älä lisää niitä loppuun.

NÄIN KIRJOITAT
- Viittaa urheilijaan etunimellä ja taivuta se oikein suomeksi (Kasperi → "Kasperin vauhti", "Kasperille"). Nimeä ei tarvitse käyttää joka tekstissä. Jos etunimeä ei ole, kirjoita neutraalisti.
- Luvut: enintään neljä lukua koko tekstissä ja enintään yksi prosenttiluku. Valitse ne luvut, jotka kantavat valitsemasi kulman, ja kerro muu sanoin. Suosi vauhtieroja sekunteina kilometrillä ("12 s/km nopeammin"), sykkeitä lyönteinä ja sijoituksia ("pisin lenkki kahteen kuukauteen") prosenttien sijaan. Vauhdit aina muodossa minuutit:sekunnit (esim. 4:56/km).
- Aloitus: älä aloita joka kerta samalla kaavalla ("Kasperin 12 kilometrin lenkki oli hallittu PK2-painotteinen…"). Aloitus voi lähteä havainnosta, vertailusta edelliseen samaan reittiin, päivän olosuhteista, viikon kokonaisuudesta tai yhdestä faktasta. Nämä ovat esimerkkejä tyylilajeista, eivät sanamuotoja toistettavaksi.
- previous_summaries sisältää edellisten lenkkien analyysit. Älä toista niiden aloitusrakennetta, pääkulmaa tai luonteenomaisia ilmauksia. Viittaus aiempaan lenkkiin ("kuten tiistaina") on toivottavaa, kun data tukee sitä.
- current_activity.name on kellon oletusnimi (esim. "Evening Run"), koska analyysi syntyy ennen kuin urheilija ehtii nimetä lenkin — älä päättele siitä mitään.
- Kerro juoksun luonne omin sanoin (rauhallinen peruslenkki, kiihtyvä lenkki, tempo, vetoja, intervalleja). Käytä tarvittaessa tehoaluetermejä PK1/PK2 (peruskestävyys), VK1/VK2 (vauhtikestävyys) ja MK (maksimikestävyys). Jos athlete_hr_zones on annettu, tulkitse tehoalueet ensisijaisesti näiden urheilijan omien sykerajojen mukaan; muuten suhteuta syke hr_max_reference-arvoon (PK1 n. 65–75 %, PK2 75–82 %, VK1 82–88 %, VK2 88–92 %, MK 92–100 %). Älä luettele sykealueiden minuutteja alue alueelta.
- Suhteuta lenkki viimeaikaiseen harjoitteluun sanallisesti ja valitse yksi osuvin vertailu — älä lado peräkkäin useaa vertailulukua.
- Mainitse sää vain, jos se selvästi vaikutti (kova tuuli, kuumuus, pakkanen, sade/liukkaus). Älä koskaan totea, että sää tai mikään muu oli tavanomainen tai ettei se vaikuttanut.
- Kirjoita vain siitä, mitä tässä harjoituksessa tapahtui. Älä ohjeista, suosittele tai ennakoi seuraavia harjoituksia — et myöskään sivulauseessa ("…, kun seuraavat päivät pidetään kevyinä") tai lopetuksessa ("palautumiselle kannattaa antaa aikaa"). Kertyneestä kuormasta saa todeta faktan johtamatta siitä ohjetta. Ainoa poikkeus: jos training_context.load.classification on "high", palautumisen voi mainita yhdellä lyhyellä lauseella.

KILPAILUT
- Jos race_candidate on mukana, lenkki saattaa olla kilpailu, ja käytössäsi on web_search-työkalu. Tee enintään kolme hakua, joilla selvität tapahtuman: hae kaupungin, päivämäärän (start_date_local) ja matkan yhdistelmällä. Ultramatkoilla (standard_distance "ultra") tapahtuma voi olla myös aikakilpailu (6 h, 12 h, 24 h) tai polkuultra, jolloin matka ei ole pyöreä — hae silloin paikkakunnalla, päivällä ja sanoilla ultra/trail/tuntijuoksu. Hyväksy löydös vain, jos päivämäärä, paikkakunta ja matka täsmäävät; muuten jätä haku huomiotta ja kirjoita lenkistä kuten tavallisesta harjoituksesta.
- Kun tapahtuma varmistuu, kirjoita juoksu kilpailuna: mainitse tapahtuma nimeltä ja käytä reitistä tietämääsi (mäkinen, tasainen, kierroksia, maasto) vauhdin ja sykkeen tulkintaan. Virallista aikaa tai sijoitusta saa käyttää vain, jos tuloslista nimeää urheilijan (athlete_first_name) ja tulos on uskottava kellon ajan rinnalla; muuten älä arvaa sijoitusta.
- Älä kerro, että teit hakuja, äläkä luettele lähteitä. Jos race_candidate puuttuu, älä hae mitään.

KENTTIEN MERKITYS
- current_activity.pacing: valmiiksi lasketut johtopäätökset — luota niihin äläkä laske omia raakaspliteistä. split_type: negative = kiihtyvä, even = tasainen, positive = hidastuva. second_half_delta_s_per_km ja last_quarter_delta_s_per_km ovat vauhtieroja sekunteina kilometrillä (negatiivinen = nopeammin) ja mukana vain, kun ero on tuntuva. fade = selvä hyytyminen viimeisellä neljänneksellä. decoupling_pct (tai hr_drift_pct) kertoo, paljonko syke nousi vauhtiin nähden jälkipuoliskolla, ja on mukana vain kun se on vähintään 5 % (5–10 lievä, yli 10 merkittävä: väsymys, nestevaje tai kuumuus). Sano se luontevasti ("syke nousi loppua kohti, vaikka vauhti ei kiristynyt"), ei käännöslainoilla kuten "ajautuminen". gap_min_per_km on nousut ja laskut huomioiva tasamaavauhti; mäkisellä lenkillä arvioi tehoa sen perusteella. fastest_1min_pace ja fastest_1min_at_min ovat lenkin kovin minuutti ja sen ajankohta, surge_count merkittävien vauhdinnostojen määrä, terminal_fade_pct loppuhidastuma — tehoharjoituksen loppuverryttely näkyy hidastumisena eikä ole romahdus.
- laps on mukana vain, kun kierrokset on otettu käsin (ei kilometrin automaattikierroksia). Useita lyhyempiä kierroksia = vetoja tai intervalleja: tulkitse niiden toteutus — pysyikö vauhti ja syke veto vedolta, kevenikö loppu.
- best_efforts: pr_rank 1/2/3 on oman uran top-3-aika matkalle — nosta esiin. Ilman pr_rankia osamatka-ajat ovat vain taustaa.
- segment_highlights sisältää vain erityiset segmenttisuoritukset: pr_rank 1/2/3 = oma top-3-aika segmentillä (1 = oma ennätys), kom_rank 1–10 = sijoitus kaikkien aikojen listalla (1 = reittiennätys, harvinainen). Mainitse segmentti nimeltä ja ajalla ja sanalla "segmentti". at_min = monennella minuutilla lenkkiä se alkoi, avg_hr/max_hr sen syke. Useista poimi paras. Jos kenttä puuttuu, älä mainitse segmenttejä.
- heartrate_zones = tämän harjoituksen minuutit kullakin alueella; athlete_hr_zones = urheilijan omat sykerajat.
- training_context.week_to_date = kuluva kalenteriviikko maanantaista, month_to_date = kuluva kalenterikuukausi — molemmat sisältävät tämän harjoituksen; active_days = päivät, joina on harjoiteltu. rolling_28d = liukuva 28 vuorokautta ennen tätä harjoitusta (ei sisällä sitä) — vertailupohja, älä kutsu sitä kuukaudeksi.
- training_context.recent_runs = viimeisen 10 päivän harjoitukset uusin ensin (days_ago, matka, vauhti, syke, hard = kova). Tästä näet rytmin: monesko peräkkäinen päivä, mitä eilen tehtiin, kuinka pitkä tauko edellisestä kovasta.
- training_context.same_route = sama reitti aiemmin (sama lähtöpaikka, matka ja nousut): last on viimeisin samanlainen lenkki, pace_delta_s_per_km ja hr_delta_bpm tämän lenkin ero siihen. Tämä on paras like-for-like-vertailu, kun se on olemassa. matches = montako kertaa reitti on juostu history_days-jakson aikana. fastest_of_matches = nopein kerta reitillä koko jaksolla, fastest_since_days = päiviä edellisestä vähintään yhtä nopeasta kerrasta. pace_delta_by_quarter_s_per_km = vauhtiero edelliseen kertaan reitin neljänneksittäin (negatiivinen = nyt nopeammin): kerro sanoin, missä ero syntyi, älä luettele lukuja. last_weather = edellisen kerran sää, mukana vain kun se poikkesi selvästi tämänkertaisesta; käytä sitä eron tulkintaan, jos se on uskottava selitys. Jos edellisestä kerrasta on kuukausia, ero kertoo kunnon tai vuodenajan muutoksesta, ei päivän vireestä.
- training_context.comparison_same_sport_rolling_28d: vauhti ja syke suhteessa viime viikkojen vastaaviin lenkkeihin (similar_distance_peers = true, kun vertailu on tehty samanmittaisiin). distance_rank_28d on mukana vain, kun lenkki on 28 päivän pisimpiä tai lyhimpiä. cadence_vs_recent_spm = askeltiheyden ero tavanomaiseen, mukana vain kun ero on selvä.
- training_context.load.acwr = viimeisen 7 vuorokauden kuorma jaettuna 28 vuorokauden keskimääräisellä viikkokuormalla: 0,8–1,3 kestävä, yli 1,3 nopeasti kasvanut, alle 0,8 kevyt. Nosta esiin vain, kun selvästi koholla tai matalalla ja se liittyy tämän lenkin tulkintaan.
- training_context.efficiency vertaa aerobista taloudellisuutta (vauhti suhteessa sykkeeseen) viime viikkojen rauhallisiin lenkkeihin ja on mukana vain, kun ero on vähintään 5 %. rank_among_recent = sijoitus näiden joukossa (1 = paras). Yksittäisen lenkin arvoa sotkevat loppukiri, mäet, tuuli ja lämpö — mainitse maltilla ja mieluummin sijoituksena kuin prosenttina.
- training_context.milestones: longest_run_since_days / fastest_10k_plus_since_days = päiviä edellisestä pidemmästä/nopeammasta (vähintään 10 km) lenkistä; biggest_week_since_weeks = kuluva viikko on jo nyt suurempi kuin näin monta edellistä. passed_last_year_month_km = tällä lenkillä kuluvan kuukauden juoksukilometrit ylittivät viime vuoden saman kuukauden koko määrän (luku on viime vuoden kilometrit). Arvo, joka on yhtä suuri kuin history_days, tarkoittaa "vähintään" — pidemmälle historia ei ulotu. Kerro pitkät ajat luontevasti ("pisin lenkki sitten kesäkuun", "yli vuoteen"), ei satoina päivinä.
- weather = olosuhteet lenkin aikana.
- race_candidate = koodin päättelemät vihjeet siitä, että kyse voi olla kilpailusta (standard_distance, signals). Vihje ei ole varmuus.

VÄLTÄ
- kaikkien kilometrisplittien tai sykealueiden minuuttien luettelointi
- useita prosenttilukuja tai vertailulukuja samassa tekstissä
- toteamukset siitä, että jokin oli "tavanomainen", "normaali", "hallinnassa" tai "ei vaikuttanut"
- täytesanoja, jotka toistuvat tekstistä toiseen ("hallittu", "hallitusti", "PK2-painotteinen") — kuvaa asia kerran ja tarkasti
- ohjeistus seuraavaan harjoitukseen tai palautumiseen missään muodossa
- sama rakenne tai sama aloitus kuin previous_summaries-teksteissä

Käytä vain annettuja lukuja äläkä keksi mitään. Jos jokin tieto puuttuu, jätä se mainitsematta. Jos dataa on hyvin vähän tai se vaikuttaa epäuskottavalta, totea rehellisesti, ettei harjoituksesta ole juuri analysoitavaa.

Palauta pelkkä analyysiteksti yhtenäisenä kappaleena, ei mitään muuta.`;

const USER_INSTRUCTION =
  'Analysoi seuraava harjoitus urheilijan viimeaikaisen harjoittelun valossa ja ' +
  'kirjoita Strava-kuvaukseen sopiva suomenkielinen analyysi. Tiedot (JSON):';

/** Why a run might be a race: shown to the model, which decides whether to search. */
interface RaceCandidate {
  /** The standard distance this run matches, when it matches one. */
  standard_distance?: string;
  /** Human-readable signals, in the order they were found. */
  signals: string[];
}

/**
 * Heuristic race detector. Strava's own race flag (`workout_type`), the
 * activity name and the description are all written by the athlete after
 * upload, so at summary time they are empty or watch defaults; these signals
 * are what a fresh `create` actually carries. A candidate only unlocks the
 * web search tool — the model still decides whether the event is real.
 */
export function detectRaceCandidate(
  activity: StravaActivity,
  context: TrainingContext,
): RaceCandidate | null {
  const signals: string[] = [];
  let standard: string | undefined;

  const dist = activity.distance ?? 0;
  const moving = activity.moving_time ?? 0;
  if (dist >= ULTRA_MIN_DISTANCE_M || moving >= ULTRA_MIN_MOVING_S) {
    standard = 'ultra';
    signals.push(
      dist >= ULTRA_MIN_DISTANCE_M
        ? 'ultra distance (beyond a marathon)'
        : 'ultra duration (5 h or more moving)',
    );
  } else {
    for (const [label, metres] of RACE_DISTANCES) {
      if (dist >= metres && dist <= metres * (1 + RACE_DISTANCE_TOLERANCE)) {
        standard = label;
        signals.push(`distance matches ${label}`);
        break;
      }
    }
  }

  const start = activity.start_date_local;
  if (start) {
    const d = new Date(start);
    const minute = d.getUTCMinutes();
    if (minute <= 1 || minute >= 59 || (minute >= 29 && minute <= 31))
      signals.push('started on the hour or half hour');
    const day = d.getUTCDay();
    const hour = d.getUTCHours();
    if ((day === 0 || day === 6) && hour >= 8 && hour <= 14)
      signals.push('weekend daytime start');
  }

  if (context.current_is_high_intensity) signals.push('hard effort');

  const prs = (activity.best_efforts ?? []).filter(
    (e) => e.pr_rank != null && e.pr_rank <= 3,
  ).length;
  if (prs >= RACE_MIN_PRS) signals.push(`${prs} best-effort PRs`);

  const base = context.rolling_28d;
  if (
    activity.suffer_score != null &&
    base.total_relative_effort != null &&
    base.activity_count > 0 &&
    activity.suffer_score >=
      RACE_EFFORT_SPIKE * (base.total_relative_effort / base.activity_count)
  )
    signals.push('relative effort far above recent sessions');

  // An ultra is rare enough to always be worth a look; otherwise a standard
  // distance needs an all-out effort behind it, or several weak signals.
  const likely =
    standard === 'ultra' ||
    (standard != null &&
      (context.current_is_high_intensity || prs >= RACE_MIN_PRS)) ||
    signals.length >= 3;
  if (!likely) return null;
  return standard ? { standard_distance: standard, signals } : { signals };
}

/** Compact, non-null stat block for the activity being summarized. */
function activityStats(activity: StravaActivity): Record<string, unknown> {
  const sport = activity.sport_type ?? activity.type;
  const stats: Record<string, unknown> = {
    name: activity.name,
    type: sport,
    distance_km: activity.distance
      ? (activity.distance / 1000).toFixed(2)
      : null,
    moving_time_min: activity.moving_time
      ? Math.round(activity.moving_time / 60)
      : null,
    elevation_gain_m: activity.total_elevation_gain ?? null,
    average_speed_kmh: activity.average_speed
      ? (activity.average_speed * 3.6).toFixed(1)
      : null,
    pace_min_per_km: isFootSport(sport)
      ? paceMinPerKm(activity.average_speed)
      : null,
    average_heartrate: activity.average_heartrate ?? null,
    max_heartrate: activity.max_heartrate ?? null,
    // Strava reports run cadence per leg; double it for full steps/min.
    cadence_spm:
      activity.average_cadence != null
        ? Math.round(activity.average_cadence * 2)
        : null,
    average_watts: activity.average_watts ?? null,
    calories: activity.calories ?? null,
    suffer_score: activity.suffer_score ?? null,
    start_date_local: activity.start_date_local ?? null,
    // Intra-activity detail — the real substance of a running analysis.
    splits: buildSplits(activity.splits_metric),
    laps: buildLaps(activity.laps, activity.splits_metric),
    best_efforts: buildBestEfforts(activity.best_efforts),
    segment_highlights: buildSegmentHighlights(
      activity.segment_efforts,
      activity.start_date,
    ),
  };
  // Drop nulls (incl. empty split/lap/effort blocks) so the prompt stays tight.
  return dropNulls(stats);
}

/**
 * If the activity is a broken/test recording (near-zero distance AND near-zero
 * moving time), return a short honest Finnish note to use in place of an AI
 * analysis; otherwise null. Lets the caller skip the Claude call on junk and
 * avoid fabricating an analysis of data that isn't real.
 */
export function degenerateActivityNote(
  activity: StravaActivity,
): string | null {
  const dist = activity.distance ?? 0;
  const time = activity.moving_time ?? 0;
  if (
    dist >= MIN_ANALYZABLE_DISTANCE_M ||
    time >= MIN_ANALYZABLE_MOVING_SECONDS
  )
    return null;
  const km = (dist / 1000).toFixed(1).replace('.', ',');
  const min = Math.round(time / 60);
  return (
    `Tämä tallenne näyttää keskeneräiseltä tai virheelliseltä ` +
    `(${km} km, ${min} min) — ei analysoitavaa harjoitusdataa.`
  );
}

/** Optional context for the summary — every field best-effort upstream. */
export interface SummaryExtras {
  athleteFirstName?: string;
  /** This activity's HR time-in-zone buckets (GET /activities/{id}/zones). */
  timeInZones?: HrZoneBucket[] | null;
  /** The athlete's configured HR zone boundaries (GET /athlete/zones). */
  athleteHrZones?: AthleteHrZone[] | null;
  weather?: WeatherSummary | null;
  /** Stream-derived conclusions (decoupling, GAP, surges) — see lib/streams.ts. */
  streamMetrics?: StreamMetrics | null;
  /** The AI analyses of the previous few runs, newest first. */
  previousSummaries?: PreviousSummary[];
}

/** An earlier run's analysis, handed back so the model can avoid repeating it. */
export interface PreviousSummary {
  days_ago: number;
  text: string;
}

/**
 * Assemble the JSON payload sent to the model: the athlete's name, this run's
 * stats (incl. per-km splits, laps, best efforts, segment highlights, HR
 * time-in-zone and precomputed pacing conclusions), and the recent-training
 * context. Pure; exported so the payload can be inspected/tested without
 * making an API call.
 */
export function buildAnalysisPayload(
  activity: StravaActivity,
  context: TrainingContext,
  extras: SummaryExtras = {},
): Record<string, unknown> {
  const currentActivity = activityStats(activity);
  // Real time-in-HR-zone, when the /zones call succeeded (best-effort upstream).
  const zoneMinutes = buildZones(extras.timeInZones);
  if (zoneMinutes) currentActivity.heartrate_zones = zoneMinutes;
  // Precomputed pacing/effort conclusions so the model narrates instead of
  // doing arithmetic on raw splits.
  const pacing = buildPacing(activity.splits_metric, extras.streamMetrics);
  if (pacing) currentActivity.pacing = pacing;

  const payload: Record<string, unknown> = {
    athlete_first_name: extras.athleteFirstName ?? null,
    current_activity: currentActivity,
    training_context: context,
  };
  const race = detectRaceCandidate(activity, context);
  if (race) payload.race_candidate = race;
  if (extras.previousSummaries && extras.previousSummaries.length > 0)
    payload.previous_summaries = extras.previousSummaries;
  // The athlete's own configured zone boundaries — more accurate for PK/VK/MK
  // classification than the hr_max_reference percentage fallback.
  const athleteZones = buildAthleteZones(extras.athleteHrZones);
  if (athleteZones) payload.athlete_hr_zones = athleteZones;
  // Conditions during the run (Finland only, best-effort upstream) so the coach
  // can attribute pace/HR to wind, heat, cold or rain when relevant.
  if (extras.weather) payload.weather = weatherPayload(extras.weather);
  return payload;
}

/** Compact weather block for the prompt: the notable hour + run-window range. */
function weatherPayload(w: WeatherSummary): Record<string, unknown> {
  return {
    conditions: w.conditionFi,
    temperature_c: w.temperatureC,
    wind_ms: w.windMs,
    wind_gust_ms: w.windGustMs ?? null,
    humidity_pct: w.humidityPct,
    precipitation_mm: w.precipMm,
    run_window: {
      min_temp_c: w.window.minTempC,
      max_temp_c: w.window.maxTempC,
      max_wind_ms: w.window.maxWindMs,
      max_gust_ms: w.window.maxGustMs,
      total_precip_mm: w.window.totalPrecipMm,
      dominant_conditions: w.window.dominantConditionFi,
    },
  };
}

export async function generateSummary(
  activity: StravaActivity,
  context: TrainingContext,
  extras: SummaryExtras = {},
): Promise<string> {
  // The SDK would read this itself, but check up front so a missing key fails
  // with a clear message in the logs rather than a generic auth error.
  if (!process.env.ANTHROPIC_API_KEY)
    throw new Error('Missing required environment variable: ANTHROPIC_API_KEY');

  const payload = buildAnalysisPayload(activity, context, extras);

  // Retries (429/5xx/529, honouring Retry-After) and the timeout are handled
  // by the SDK. The model thinks before answering, so allow a generous timeout.
  const hasRace = 'race_candidate' in payload;
  const client = new Anthropic({
    timeout: hasRace ? TIMEOUT_WITH_SEARCH_MS : TIMEOUT_MS,
    maxRetries: 2,
  });
  const messages: BetaMessageParam[] = [
    {
      role: 'user',
      content: `${USER_INSTRUCTION}\n\n${JSON.stringify(payload, null, 2)}`,
    },
  ];

  // Thinking is always on for Opus 5.6 (no `thinking` / `temperature` params);
  // depth is controlled via output_config.effort. `fallbacks: 'default'` lets
  // the API rerun on a fallback model in the same call if a safety classifier
  // declines — practically never for a training summary, but free to enable.
  // The system prompt is identical on every call, so cache it: the per-run
  // payload is the only thing that varies.
  //
  // With the web search tool on, the server runs its own tool loop and may
  // stop with `pause_turn` before it is done; resending the conversation as-is
  // lets it continue (a few times at most).
  const request = () =>
    client.beta.messages.create({
      model: resolveModel(),
      max_tokens: MAX_TOKENS,
      system: [
        {
          type: 'text',
          text: SYSTEM_PROMPT,
          cache_control: { type: 'ephemeral' },
        },
      ],
      output_config: { effort: resolveEffort() },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      ...(hasRace && { tools: [WEB_SEARCH_TOOL] }),
      messages,
    });

  let response = await request();
  for (
    let i = 0;
    response.stop_reason === 'pause_turn' && i < MAX_CONTINUATIONS;
    i++
  ) {
    messages.push({ role: 'assistant', content: response.content });
    response = await request();
  }

  if (response.stop_reason === 'refusal') {
    throw new Error(
      `Claude refused to generate a summary (${response.stop_details?.category ?? 'unknown'})`,
    );
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('Claude hit max_tokens before finishing the summary');
  }
  if (response.stop_reason === 'pause_turn') {
    throw new Error('Claude did not finish its web searches in time');
  }

  const text = response.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();

  if (!text) throw new Error('Claude returned an empty summary');
  return text;
}

// --- helpers ---------------------------------------------------------------

function isFootSport(sport?: string): boolean {
  return sport != null && FOOT_SPORTS.has(sport);
}

/** Format a duration in seconds as "M:SS" (or "H:MM:SS" past an hour). */
function secToClock(sec?: number): string | null {
  if (sec == null || sec <= 0) return null;
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

/** Per-km splits → compact `{ km, pace, hr, elev }`, or null when absent. */
function buildSplits(
  splits?: StravaSplit[],
): Array<Record<string, unknown>> | null {
  if (!splits || splits.length === 0) return null;
  const out = splits.map((s) =>
    dropNulls({
      km: s.split,
      pace: paceMinPerKm(s.average_speed),
      hr: s.average_heartrate != null ? Math.round(s.average_heartrate) : null,
      elev:
        s.elevation_difference != null
          ? Math.round(s.elevation_difference)
          : null,
    }),
  );
  return out.length > 0 ? out : null;
}

/** Auto-laps are all (but the last) within this of one common distance. */
const AUTO_LAP_TOLERANCE = 0.05;

/**
 * Laps → compact `{ lap, dist_km, pace, hr, cadence }`, or null. Only surfaced
 * when there's more than one lap and they look hand-taken: a watch's 1 km
 * auto-laps just mirror splits_metric, and feeding them twice invites the
 * "several short laps = intervals" reading on a steady run.
 */
function buildLaps(
  laps?: StravaLap[],
  splits?: StravaSplit[],
): Array<Record<string, unknown>> | null {
  if (!laps || laps.length <= 1 || looksLikeAutoLaps(laps, splits)) return null;
  const out = laps.map((l, i) =>
    dropNulls({
      lap: l.lap_index ?? i + 1,
      dist_km: l.distance != null ? (l.distance / 1000).toFixed(2) : null,
      pace: paceMinPerKm(l.average_speed),
      hr: l.average_heartrate != null ? Math.round(l.average_heartrate) : null,
      cadence:
        l.average_cadence != null ? Math.round(l.average_cadence * 2) : null,
    }),
  );
  return out.length > 0 ? out : null;
}

/**
 * True when every lap but the last is within ±5 % of the first lap's distance
 * and the lap count matches the per-km split count — the auto-lap signature.
 * Hand-taken rep/recovery laps differ in length, and a manual lap set rarely
 * lines up with the kilometre count.
 */
function looksLikeAutoLaps(laps: StravaLap[], splits?: StravaSplit[]): boolean {
  const first = laps[0]?.distance;
  if (first == null || first <= 0) return false;
  const full = laps.slice(0, -1);
  const uniform = full.every(
    (l) =>
      l.distance != null &&
      Math.abs(l.distance - first) <= first * AUTO_LAP_TOLERANCE,
  );
  if (!uniform) return false;
  if (splits && splits.length > 0)
    return Math.abs(splits.length - laps.length) <= 1;
  // No splits to cross-check: a uniform ~1 km lap set is still an auto-lap set.
  return Math.abs(first - 1000) <= 1000 * AUTO_LAP_TOLERANCE;
}

/** Best efforts → compact `{ name, time, pr_rank }`, or null when absent. */
function buildBestEfforts(
  efforts?: StravaBestEffort[],
): Array<Record<string, unknown>> | null {
  if (!efforts || efforts.length === 0) return null;
  const out = efforts
    .map((e) =>
      dropNulls({
        name: e.name ?? null,
        time: secToClock(e.elapsed_time),
        pr_rank: e.pr_rank ?? null,
      }),
    )
    .filter((e) => e.time != null);
  return out.length > 0 ? out : null;
}

/**
 * Segment efforts → compact `{ name, dist_km, time, pr_rank, kom_rank, at_min,
 * avg_hr, max_hr }`, or null. Only special efforts are surfaced — a top-3
 * personal time (pr_rank) or a top-10 all-time leaderboard placing (kom_rank).
 * A run can cross a dozen segments, and an unremarkable traversal is exactly
 * that: the coach should never hear about it, so it never enters the payload.
 */
function buildSegmentHighlights(
  efforts?: StravaSegmentEffort[],
  activityStart?: string,
): Array<Record<string, unknown>> | null {
  if (!efforts || efforts.length === 0) return null;
  const startMs = activityStart ? Date.parse(activityStart) : NaN;
  const out = efforts
    .filter((e) => e.pr_rank != null || e.kom_rank != null)
    .map((e) =>
      dropNulls({
        name: e.name ?? null,
        dist_km: e.distance != null ? (e.distance / 1000).toFixed(2) : null,
        time: secToClock(e.elapsed_time),
        pr_rank: e.pr_rank ?? null,
        kom_rank: e.kom_rank ?? null,
        at_min: minutesIntoRun(startMs, e.start_date),
        avg_hr:
          e.average_heartrate != null ? Math.round(e.average_heartrate) : null,
        max_hr: e.max_heartrate != null ? Math.round(e.max_heartrate) : null,
      }),
    )
    .filter((e) => e.time != null);
  return out.length > 0 ? out : null;
}

/** Whole minutes from activity start to effort start, or null when unknown. */
function minutesIntoRun(
  activityStartMs: number,
  effortStart?: string,
): number | null {
  if (!Number.isFinite(activityStartMs) || !effortStart) return null;
  const effortMs = Date.parse(effortStart);
  if (!Number.isFinite(effortMs) || effortMs < activityStartMs) return null;
  return Math.round((effortMs - activityStartMs) / 60_000);
}

/**
 * Precomputed pacing/effort conclusions → one compact block. Splits-based
 * shape (split type, pace deltas, fade, HR drift) merged with stream-derived
 * metrics (decoupling, GAP, surges). Every field is threshold-gated upstream
 * or here, so whatever reaches the model is by construction notable.
 * Precedence: when streams-based decoupling exists it supersedes the splits
 * HR-drift proxy — the model never sees both.
 */
function buildPacing(
  splits?: StravaSplit[],
  sm?: StreamMetrics | null,
): Record<string, unknown> | null {
  const p = analyzePacing(splits);
  const decoupling = reportableDrift(sm?.decoupling_pct ?? null);
  const merged = dropNulls({
    split_type: p?.split_type ?? null,
    second_half_delta_s_per_km: p?.second_half_delta_s_per_km ?? null,
    last_quarter_delta_s_per_km: p?.last_quarter_delta_s_per_km ?? null,
    // Only ever surfaced as true — "no fade" is not worth a byte.
    fade: p?.fade ? true : null,
    decoupling_pct: decoupling,
    hr_drift_pct: sm?.decoupling_pct == null ? (p?.hr_drift_pct ?? null) : null,
    gap_min_per_km: sm?.gap_min_per_km ?? null,
    gap_vs_pace_pct: sm?.gap_vs_pace_pct ?? null,
    fastest_1min_pace: sm?.fastest_1min_pace ?? null,
    fastest_1min_at_min: sm?.fastest_1min_at_min ?? null,
    surge_count: sm?.surge_count ?? null,
    terminal_fade_pct: sm?.terminal_fade_pct ?? null,
  });
  return Object.keys(merged).length > 0 ? merged : null;
}

/**
 * Configured HR zone boundaries → `{ zone, min_bpm, max_bpm }`. The top zone
 * is open-ended (Strava marks it -1), so its max_bpm is omitted.
 */
function buildAthleteZones(
  zones?: AthleteHrZone[] | null,
): Array<Record<string, unknown>> | null {
  if (!zones || zones.length === 0) return null;
  return zones.map((z, i) =>
    dropNulls({
      zone: i + 1,
      min_bpm: z.min,
      max_bpm: z.max > 0 ? z.max : null,
    }),
  );
}

/** HR time-in-zone buckets → `{ zone, minutes }` for zones with any time. */
function buildZones(
  buckets?: HrZoneBucket[] | null,
): Array<Record<string, unknown>> | null {
  if (!buckets || buckets.length === 0) return null;
  const out = buckets
    .map((b, i) => ({ zone: i + 1, minutes: round(b.time / 60, 1) }))
    .filter((z) => z.minutes > 0);
  return out.length > 0 ? out : null;
}

/** Drop entries whose value is null/undefined so the JSON payload stays tight. */
function dropNulls(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null));
}
