import type { PlanSlot } from './strategy'
import { addMs, SLOT_MS, slotStartOf } from './time'
import type { BatteryMode, Locale, PriceSlot } from './types'

/**
 * Texts for push notifications. Pure functions so they can be tested without a database.
 * Each returns the message per language: every device gets it in the language it was set to.
 */
export interface PushText {
  title: string
  body: string
  url?: string
  tag?: string
}
export type LocalizedPush = (locale: Locale) => PushText

const eur = (v: number) => new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR' }).format(v)
const hhmm = (d: Date, timeZone: string) => d.toLocaleTimeString('nl-NL', { timeZone, hour: '2-digit', minute: '2-digit' })

const PROVIDER_NAME: Record<string, Record<Locale, string>> = {
  tibber: { en: 'Tibber', nl: 'Tibber' },
  solaredge: { en: 'SolarEdge', nl: 'SolarEdge' },
  ecoflow_official: { en: 'EcoFlow developer API', nl: 'EcoFlow-ontwikkelaars-API' },
  zeekr: { en: 'Zeekr', nl: 'Zeekr' },
  tibber_app: { en: 'Tibber app (charging)', nl: 'Tibber-app (laden)' },
  hue: { en: 'Philips Hue', nl: 'Philips Hue' },
  nest: { en: 'Google Nest', nl: 'Google Nest' },
  sonos: { en: 'Sonos', nl: 'Sonos' },
  abrp: { en: 'A Better Routeplanner', nl: 'A Better Routeplanner' },
  midea: { en: 'Midea (air conditioner)', nl: 'Midea (airco)' },
  tuya: { en: 'Tuya (indoor temperature)', nl: 'Tuya (binnentemperatuur)' },
  connectlife: { en: 'ConnectLife (dryer)', nl: 'ConnectLife (droger)' },
}

/** Only grid charging and discharging are worth a notification; the other modes are the quiet default. */
export function planChangeMessage(plan: PlanSlot[], now: Date, prevMode: BatteryMode | undefined, timeZone: string): LocalizedPush | null {
  const i = plan.findIndex((p) => p.slotStart.getTime() === slotStartOf(now).getTime())
  const slot = plan[i]
  if (!slot || slot.action === prevMode || (slot.action !== 'charge_grid' && slot.action !== 'discharge')) return null
  let end = i
  while (plan[end + 1]?.action === slot.action) end++
  const until = hhmm(addMs(plan[end]!.slotStart, SLOT_MS), timeZone)
  const avg = plan.slice(i, end + 1).reduce((s, p) => s + p.price, 0) / (end - i + 1)
  const text = {
    charge_grid: {
      en: { title: 'Charging from the grid', body: `Cheap power at ${eur(avg)}/kWh until ${until}.` },
      nl: { title: 'Laden van het net', body: `Goedkope stroom voor ${eur(avg)}/kWh tot ${until}.` },
    },
    discharge: {
      en: { title: 'Batteries are discharging', body: `Power costs ${eur(avg)}/kWh until ${until}, using stored energy instead.` },
      nl: { title: 'Batterijen ontladen', body: `Stroom kost ${eur(avg)}/kWh tot ${until}, daarom gebruiken we de opgeslagen energie.` },
    },
  }[slot.action]
  return (l) => ({ ...text[l], url: '/plan', tag: 'plan' })
}

/** Summary of a day's prices: cheapest and most expensive hour. */
export function pricesMessage(slots: PriceSlot[], timeZone: string): LocalizedPush | null {
  if (!slots.length) return null
  const hours = new Map<number, { start: Date; sum: number; n: number }>()
  for (const s of slots) {
    const key = Math.floor(s.slotStart.getTime() / 3600_000)
    const h = hours.get(key) ?? { start: s.slotStart, sum: 0, n: 0 }
    h.sum += s.total
    h.n++
    hours.set(key, h)
  }
  const avg = [...hours.values()].map((h) => ({ start: h.start, price: h.sum / h.n }))
  const min = avg.reduce((a, b) => (b.price < a.price ? b : a))
  const max = avg.reduce((a, b) => (b.price > a.price ? b : a))
  const lo = hhmm(min.start, timeZone)
  const hi = hhmm(max.start, timeZone)
  const text = {
    en: { title: "Tomorrow's prices are in", body: `Cheapest ${lo} at ${eur(min.price)}, most expensive ${hi} at ${eur(max.price)}.` },
    nl: { title: 'De prijzen van morgen zijn er', body: `Goedkoopst ${lo} voor ${eur(min.price)}, duurst ${hi} voor ${eur(max.price)}.` },
  }
  return (l) => ({ ...text[l], url: '/plan', tag: 'prices' })
}

/** A car was just plugged in at home: tap to set when it has to leave, for Tibber's smart charging. */
export function departureAskMessage(carName: string, carId: number): LocalizedPush {
  return (l) =>
    l === 'nl'
      ? { title: `${carName} is aangesloten`, body: 'Wanneer moet je weer weg? Tik om de vertrektijd in Tibber te zetten.', url: `/cars?departure=${carId}`, tag: `departure-${carId}` }
      : { title: `${carName} is plugged in`, body: 'When do you need to leave? Tap to set the departure time in Tibber.', url: `/cars?departure=${carId}`, tag: `departure-${carId}` }
}

/** The climate for a departure could not start: the car refused it, or the battery was too low to spend on it */
export function climateProblemMessage(carName: string, time: string, why: 'failed' | 'battery', error?: string): LocalizedPush {
  return (l) => {
    const text =
      why === 'battery'
        ? l === 'nl'
          ? { title: `${carName} niet voorverwarmd`, body: `De accu is te leeg om voor vertrek ${time} te klimatiseren zonder lader.` }
          : { title: `${carName} not preconditioned`, body: `The battery is too low to precondition for ${time} off the charger.` }
        : l === 'nl'
          ? { title: `${carName} niet voorverwarmd`, body: `Klimatiseren voor vertrek ${time} lukte niet${error ? `: ${error}` : '.'}`.slice(0, 200) }
          : { title: `${carName} not preconditioned`, body: `Could not start the climate for ${time}${error ? `: ${error}` : '.'}`.slice(0, 200) }
    return { ...text, url: '/cars', tag: `climate-${carName}` }
  }
}

export function integrationErrorMessage(provider: string, error: string): LocalizedPush {
  return (l) => {
    const name = PROVIDER_NAME[provider]?.[l] ?? provider
    // The error itself comes from the provider and stays as it is
    return { title: l === 'nl' ? `Verbindingsprobleem met ${name}` : `${name} connection problem`, body: error.slice(0, 180), url: '/settings/connections', tag: `error-${provider}` }
  }
}

export function dailyMessage(t: { savingNaive: number; dischargedKwh: number; chargedSolarKwh: number; chargedGridKwh: number }): LocalizedPush {
  return (l) => {
    const n = (v: number) => (l === 'nl' ? v.toFixed(1).replace('.', ',') : v.toFixed(1))
    const parts = [l === 'nl' ? `${n(t.dischargedKwh)} kWh uit de batterijen gebruikt` : `${n(t.dischargedKwh)} kWh used from the batteries`]
    if (t.chargedSolarKwh >= 0.05) parts.push(l === 'nl' ? `${n(t.chargedSolarKwh)} kWh zonne-energie opgeslagen` : `${n(t.chargedSolarKwh)} kWh solar stored`)
    if (t.chargedGridKwh >= 0.05) parts.push(l === 'nl' ? `${n(t.chargedGridKwh)} kWh goedkoop ingekocht` : `${n(t.chargedGridKwh)} kWh bought cheap`)
    const title = l === 'nl' ? `Vandaag ${eur(t.savingNaive)} bespaard` : `Saved ${eur(t.savingNaive)} today`
    return { title, body: `${parts.join(', ')}.`, url: '/savings', tag: 'daily' }
  }
}

/** Sent from Settings to check that notifications reach this device */
export const testMessage: LocalizedPush = (l) =>
  l === 'nl' ? { title: 'WattsWise', body: 'Meldingen werken 🎉', url: '/settings/general', tag: 'test' } : { title: 'WattsWise', body: 'Notifications work 🎉', url: '/settings/general', tag: 'test' }

const when = (d: Date, now: Date, timeZone: string, l: Locale) => {
  const day = (x: Date) => x.toLocaleDateString('en-CA', { timeZone })
  const time = hhmm(d, timeZone)
  if (day(d) === day(now)) return time
  const date = d.toLocaleDateString(l === 'nl' ? 'nl-NL' : 'en-GB', { timeZone, day: 'numeric', month: 'short' })
  return l === 'nl' ? `${date} ${time}` : `${date}, ${time}`
}

const duration = (ms: number, l: Locale) => {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return l === 'nl' ? `${min} min` : `${min} min`
  const h = Math.round(min / 60)
  if (h < 48) return l === 'nl' ? `${h} uur` : `${h} ${h === 1 ? 'hour' : 'hours'}`
  const d = Math.round(h / 24)
  return l === 'nl' ? `${d} dagen` : `${d} days`
}

/** The Tibber Pulse sent nothing for a while: the house load and solar surplus are blind until it's back */
export function pulseDownMessage(since: Date, now: Date, timeZone: string): LocalizedPush {
  return (l) =>
    l === 'nl'
      ? {
          title: 'Tibber Pulse geeft geen data',
          body: `Sinds ${when(since, now, timeZone, l)} komen er geen meterstanden binnen. Kijk of de Pulse nog brandt of haal hem even uit de meter. Je krijgt bericht als hij terug is.`,
          url: '/settings/connections',
          tag: 'pulse',
        }
      : {
          title: 'Tibber Pulse sends no data',
          body: `No meter readings since ${when(since, now, timeZone, l)}. Check whether the Pulse is lit, or unplug it from the meter for a moment. You'll hear when it's back.`,
          url: '/settings/connections',
          tag: 'pulse',
        }
}

export function pulseUpMessage(downForMs: number): LocalizedPush {
  return (l) =>
    l === 'nl'
      ? { title: 'Tibber Pulse is terug', body: `Na ${duration(downForMs, l)} zonder data komen de meterstanden weer binnen.`, url: '/', tag: 'pulse' }
      : { title: 'Tibber Pulse is back', body: `Meter readings are coming in again after ${duration(downForMs, l)} without data.`, url: '/', tag: 'pulse' }
}

/**
 * Someone at the door, a person or motion at a camera. Tapping opens the Security tab with that camera live.
 * A ring gets its own tag, so it always sounds; motion and a person replace each other per camera.
 */
export function nestEventMessage(kind: 'chime' | 'person' | 'motion', camera: { id: string; name: string }, at: Date, timeZone: string): LocalizedPush {
  const time = hhmm(at, timeZone)
  const url = `/security?live=${encodeURIComponent(camera.id)}`
  const text = {
    chime: { nl: { title: 'Er wordt aangebeld', body: `${camera.name}, ${time}. Tik voor live beeld.` }, en: { title: 'Someone’s at the door', body: `${camera.name}, ${time}. Tap to watch live.` } },
    person: { nl: { title: `Persoon bij ${camera.name}`, body: `Gezien om ${time}. Tik voor live beeld.` }, en: { title: `Person at ${camera.name}`, body: `Seen at ${time}. Tap to watch live.` } },
    motion: { nl: { title: `Beweging bij ${camera.name}`, body: `Om ${time}. Tik voor live beeld.` }, en: { title: `Motion at ${camera.name}`, body: `At ${time}. Tap to watch live.` } },
  }[kind]
  const tag = kind === 'chime' ? `nest-ring-${camera.id}-${at.getTime()}` : `nest-${camera.id}`
  return (l) => ({ ...text[l], url, tag })
}

/** The dryer is done: how long it took and what it used. Replaces an earlier one for the same dryer. */
export function dryerDoneMessage(dryer: { id: string; name: string }, cycle: { startedAt: Date; endedAt: Date; kwh: number | null; price?: number | null }): LocalizedPush {
  return (l) => {
    const took = duration(cycle.endedAt.getTime() - cycle.startedAt.getTime(), l)
    const kwh = cycle.kwh == null || cycle.kwh < 0.05 ? null : l === 'nl' ? cycle.kwh.toFixed(1).replace('.', ',') : cycle.kwh.toFixed(1)
    const cost = kwh && cycle.price != null ? ` (${eur(cycle.kwh! * cycle.price)})` : ''
    const body =
      l === 'nl'
        ? `De was is droog na ${took}${kwh ? `, ${kwh} kWh gebruikt${cost}` : ''}. Haal hem eruit voor hij kreukt.`
        : `The laundry is dry after ${took}${kwh ? `, ${kwh} kWh used${cost}` : ''}. Take it out before it creases.`
    return { title: l === 'nl' ? `${dryer.name} is klaar` : `${dryer.name} is done`, body, url: '/', tag: `dryer-${dryer.id}` }
  }
}

/** The dryer's water container is full: it stops until it is emptied */
export function dryerWaterboxMessage(dryer: { id: string; name: string }): LocalizedPush {
  return (l) =>
    l === 'nl'
      ? { title: `Waterbak van ${dryer.name} is vol`, body: 'Leeg de waterbak, anders stopt de droger.', url: '/', tag: `dryer-water-${dryer.id}` }
      : { title: `${dryer.name}: water container full`, body: 'Empty the water container, or the dryer stops.', url: '/', tag: `dryer-water-${dryer.id}` }
}

/** A planned start went out: when the laundry will be dry and at what price */
export function dryerStartedMessage(dryer: { id: string; name: string }, endAt: Date, avgPrice: number, timeZone: string): LocalizedPush {
  const until = hhmm(endAt, timeZone)
  return (l) =>
    l === 'nl'
      ? { title: `${dryer.name} is gestart`, body: `Op het goedkoopste moment, gemiddeld ${eur(avgPrice)}/kWh. Klaar rond ${until}.`, url: '/settings/appliances', tag: `dryer-${dryer.id}` }
      : { title: `${dryer.name} has started`, body: `At the cheapest moment, ${eur(avgPrice)}/kWh on average. Done around ${until}.`, url: '/settings/appliances', tag: `dryer-${dryer.id}` }
}

/** A planned start could not go out, and what to do about it */
export function dryerStartFailedMessage(dryer: { id: string; name: string }, reason: 'offline' | 'remote' | 'off' | 'refused'): LocalizedPush {
  const why = {
    offline: { nl: 'De droger is offline.', en: 'The dryer is offline.' },
    remote: { nl: 'Op afstand starten staat niet aan op de droger.', en: 'Remote start is not switched on at the dryer.' },
    off: { nl: 'De droger staat uit.', en: 'The dryer is switched off.' },
    refused: { nl: 'De droger weigerde het startcommando.', en: 'The dryer refused the start command.' },
  }[reason]
  return (l) =>
    l === 'nl'
      ? { title: `${dryer.name} is niet gestart`, body: `${why.nl} Start hem zelf, of plan opnieuw bij Instellingen › Huishoudelijk.`, url: '/settings/appliances', tag: `dryer-${dryer.id}` }
      : { title: `${dryer.name} did not start`, body: `${why.en} Start it yourself, or plan again in Settings › Appliances.`, url: '/settings/appliances', tag: `dryer-${dryer.id}` }
}
