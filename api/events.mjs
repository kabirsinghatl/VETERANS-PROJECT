import {getCache} from '@vercel/functions';

const source = new URL('https://www.cobbcollaborative.org/wp-json/tribe/events/v1/events');
const organizer = 'Cobb Collaborative';
const cacheKey = 'cobb-veteran-events-v1';
const day = 86400;
const veteranTopic = /\b(veterans?|military families|service members)\b/i;

function plainText(value) {
  const entities = {'&amp;':'&','&#038;':'&','&#8211;':'–','&#8217;':'’','&quot;':'"','&nbsp;':' '};
  return String(value ?? '').replace(/<[^>]*>/g,' ').replace(/&(?:amp|#038|#8211|#8217|quot|nbsp);/g, entity => entities[entity])
    .replace(/\s+/g,' ').trim().slice(0,220);
}

function utcDate(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
    ? Date.parse(value.replace(' ','T')+'Z') : NaN;
}

export function normalizeEvents(rows, now = Date.now()) {
  const unique = new Map();
  for (const row of rows) {
    const title = plainText(row?.title);
    if (!title || !veteranTopic.test(title) || /\bcancel(?:ed|led)\b/i.test(title)) continue;
    const startsAt = utcDate(row.utc_start_date);
    const end = utcDate(row.utc_end_date);
    if (!Number.isFinite(startsAt) || !Number.isFinite(end) || startsAt >= end || end <= now) continue;
    let url;
    try { url = new URL(row.url); } catch { continue; }
    if (url.origin !== source.origin || !url.pathname.startsWith('/event/') || url.username || url.password) continue;
    url.search = '';
    url.hash = '';
    const venue = plainText(row.venue?.venue) || 'Check organizer for location';
    const city = plainText(row.venue?.city);
    const address = plainText(row.venue?.address);
    unique.set(url.href, {title, venue, city, address: [address,city].filter(Boolean).join(', '), url:url.href,
      startsAt:new Date(startsAt).toISOString(), expires:new Date(end).toISOString(), organizer});
  }
  return [...unique.values()].sort((a,b)=>a.startsAt.localeCompare(b.startsAt)).slice(0,30);
}

async function refresh(now) {
  const query = new URLSearchParams({per_page:'15',search:'veteran'});
  const alternate = new URL('/', source);
  alternate.search = new URLSearchParams({rest_route:'/tribe/events/v1/events', ...Object.fromEntries(query)});
  const primary = new URL(source);
  primary.search = query;
  const payload = await Promise.any([primary, alternate].map(async url => {
    const response = await fetch(url, {
      headers:{Accept:'application/json','User-Agent':'ForTheVeterans-Calendar/1.0'},
      signal:AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error('Organizer feed HTTP '+response.status);
    if (new URL(response.url).origin !== source.origin) throw new Error('Unexpected organizer host');
    const result = await response.json();
    if (!Array.isArray(result.events)) throw new Error('Unexpected organizer feed');
    return result;
  }));
  return {checkedAt:new Date(now).toISOString(), events:normalizeEvents(payload.events,now)};
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control','no-store');
  if (request.method !== 'GET') {
    response.setHeader('Allow','GET');
    return response.status(405).json({error:'Method not allowed'});
  }
  const cache = getCache();
  const now = Date.now();
  let saved;
  try { saved = await cache.get(cacheKey); } catch { /* The feed is still usable. */ }
  const checked = Date.parse(saved?.checkedAt);
  if (now - checked >= 20 * 3600000 || !Number.isFinite(checked)) {
    try {
      const latest = await refresh(now);
      try { await cache.set(cacheKey,latest,{ttl:7*day}); } catch { /* Return the fresh feed even if caching fails. */ }
      saved = latest;
    } catch (error) {
      const failures = (error.errors ?? [error]).map(failure=>({
        message:failure.message, cause:failure.cause?.code ?? failure.cause?.message
      }));
      console.error('Cobb Collaborative calendar refresh failed', failures);
      if (!saved) return response.status(503).json({error:'Organizer feed temporarily unavailable'});
    }
  }
  return response.status(200).json({
    source: organizer, checkedAt:saved.checkedAt, stale:now-Date.parse(saved.checkedAt)>day*1000,
    events:saved.events.filter(event=>Date.parse(event.expires)>now)
  });
}

