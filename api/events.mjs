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


const countyOrigin = 'https://www.cobbcounty.gov';
const vaOrigin = 'https://www.va.gov';
const calendarSources = [
  {name: organizer, key: cacheKey, refresh},
  {name: 'Cobb County', key: 'county-veteran-events-v1', refresh: refreshCounty},
  {name: 'VA Atlanta Health Care', key: 'va-atlanta-events-v1', refresh: refreshVa}
];

function normalizeDatedEvents(rows, now, origin, pathPrefix, name) {
  const entries = new Map();
  for (const row of rows) {
    const title = plainText(row.title);
    const startsAt = Date.parse(row.start);
    const endsAt = Date.parse(row.end);
    if (!title || /\bcancel(?:ed|led)\b/i.test(title) || !(now < endsAt && startsAt < endsAt)) continue;
    let url;
    try { url = new URL(row.url,origin); } catch { continue; }
    if (url.origin !== origin || !url.pathname.startsWith(pathPrefix) || url.username || url.password) continue;
    url.search = '';
    url.hash = '';
    const date = new Date(startsAt).toISOString();
    entries.set(url.href.replace(/\/$/,'')+'|'+date,{
      title, url:url.href, organizer:name, startsAt:date, expires:new Date(endsAt).toISOString(),
      venue:plainText(row.venue)||'Check organizer for location', city:plainText(row.city), address:plainText(row.address)
    });
  }
  return [...entries.values()].sort((a,b)=>a.startsAt.localeCompare(b.startsAt)).slice(0,30);
}

export function countyRows(payload) {
  const rows = payload?.graphqlEventsSearchWww?.results;
  if (!Array.isArray(rows)) throw new Error('Unexpected Cobb County calendar');
  return rows.filter(row=>row && /\b(veterans?|vet fair|military families|service members|armed forces)\b/i.test(plainText(row.title)))
    .map(row=>({
      title:row.title, url:row.path, start:row.startDate?.time, end:row.endDate?.time,
      venue:row.virtualEvent ? 'Online' : row.location?.title, city:row.eventAddress?.locality,
      address:row.virtualEvent ? '' : [row.eventAddress?.addressLine1,row.eventAddress?.locality,row.eventAddress?.postalCode].filter(Boolean).join(', ')
    }));
}

export function vaRows(html) {
  for (const match of html.matchAll(/<script\s+[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let schema;
    try { schema=JSON.parse(match[1]); } catch { continue; }
    if (schema?.['@type'] !== 'ItemList' || schema.name !== 'Events' || !Array.isArray(schema.itemListElement)) continue;
    return schema.itemListElement.map(entry=>entry?.item).filter(event=>event?.['@type']==='Event' &&
      !/EventCancelled|EventPostponed/i.test(event.eventStatus||'')).map(event=>{
      const place = event.location;
      const address = place?.address;
      return {title:event.name, url:event.url, start:event.startDate, end:event.endDate, venue:place?.name,
        city:address?.addressLocality, address:[address?.streetAddress,address?.addressLocality,address?.postalCode].filter(Boolean).join(', ')};
    });
  }
  throw new Error('VA Atlanta calendar metadata unavailable');
}

async function fetchOfficial(url, format) {
  const response = await fetch(url,{headers:{Accept:format,'User-Agent':'ForTheVeterans-Calendar/1.0'},
    signal:AbortSignal.timeout(10000)});
  if (!response.ok || new URL(response.url).origin !== url.origin) throw new Error('Official calendar HTTP '+response.status);
  return format==='application/json' ? response.json() : response.text();
}

async function refreshCounty(now) {
  const url = new URL('/api/search/events',countyOrigin);
  url.search = new URLSearchParams({page:'1',search:'veteran',fromDate:'',toDate:'',department:'',category:'',age:'',location:'',pageSize:'30'});
  const rows = countyRows(await fetchOfficial(url,'application/json'));
  return {checkedAt:new Date(now).toISOString(),events:normalizeDatedEvents(rows,now,countyOrigin,'/events/','Cobb County')};
}

async function refreshVa(now) {
  const url = new URL('/atlanta-health-care/events/',vaOrigin);
  const rows = vaRows(await fetchOfficial(url,'text/html'));
  return {checkedAt:new Date(now).toISOString(),events:normalizeDatedEvents(rows,now,vaOrigin,'/atlanta-health-care/events/','VA Atlanta Health Care')};
}

async function updateSource(source,cache,now) {
  let saved;
  try { saved = await cache.get(source.key); } catch { /* Continue with the public feed. */ }
  const age = now-Date.parse(saved?.checkedAt);
  let failed = false;
  if (!(age < 20 * 3600000)) {
    try {
      saved = await source.refresh(now);
      try { await cache.set(source.key,saved,{ttl:7*day}); } catch { /* Use the just-fetched data. */ }
    } catch (error) {
      failed = true;
      console.error('Calendar refresh failed',source.name,error.message);
    }
  }
  return {
    name:source.name, checkedAt:saved?.checkedAt ?? null,
    stale:failed || now-Date.parse(saved?.checkedAt)>day*1000,
    events:(saved?.events ?? []).filter(event=>Date.parse(event.expires)>now)
  };
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control','no-store');
  if (request.method !== 'GET') {
    response.setHeader('Allow','GET');
    return response.status(405).json({error:'Method not allowed'});
  }
  const cache = getCache();
  const now = Date.now();
  const results = await Promise.all(calendarSources.map(source=>updateSource(source,cache,now)));
  if (results.every(source=>!source.checkedAt)) return response.status(503).json({error:'Organizer feeds temporarily unavailable'});
  const events = results.flatMap(source=>source.events).sort((a,b)=>a.startsAt.localeCompare(b.startsAt));
  return response.status(200).json({sources:results.map(({name,checkedAt,stale})=>({name,checkedAt,stale})),events});
}
