import { startOfLocalDay } from '../../lib/time'
import { savingsByPeriod } from '../../services/ledger'
import { solarByPeriod } from '../../services/solar'
import { parseSolarCount, widgetToday } from '../../../shared/widgetToday'

/**
 * Today's savings for the iPhone Home and Lock Screen widget (ios/App/WattsWiseWidget): only the two ledger
 * sums Home's "Vandaag bespaard" is made of, so the widget's refreshes stay cheap. `solar` is the device's
 * solar setting (house, fed_in or both), which the app passes on to the widget.
 */
export default defineEventHandler(async (event) => {
  const { site } = await requireSite(event)
  const now = new Date()
  const dayStart = startOfLocalDay(now, site.timezone)
  const db = useDb()
  const [[battery], [solar]] = await Promise.all([savingsByPeriod(db, site, 'day', dayStart, now), solarByPeriod(db, site, 'day', dayStart, now)])
  setResponseHeader(event, 'Cache-Control', 'no-store')
  return { at: now.toISOString(), currency: 'EUR', ...widgetToday(battery, solar, parseSolarCount(getQuery(event).solar)) }
})
