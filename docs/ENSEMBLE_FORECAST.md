# Ensemble forecast uncertainty

The timeline's forecast is a single model run. To show how sure it is, forecast columns also carry the spread of an ensemble: many runs of one model from slightly different starting points. Code: `src/net/ensembleForecast.js` (data) and `UncertaintyBand` in `src/timeline/day-column-visuals.js` (drawing).

## Source

**ECMWF IFS ensemble at 0.25°, through the [Open-Meteo Ensemble API](https://open-meteo.com/en/docs/ensemble-api)** (`models=ecmwf_ifs025_ensemble`). Documentation read, and the live API checked, on 2027-01-01.

| | |
| --- | --- |
| Members | 51 (`temperature_2m`, then `temperature_2m_member01` to `_member50`) |
| Coverage | Global, 0.25° (about 25 km) |
| Time step | 3-hourly in the model, interpolated to hourly by the API |
| Horizon | 15 days. The timeline needs 10. Past the horizon the API sends `null` |
| Updates | Every 6 hours |
| Access | No key, CORS `*`, the host family the app already uses |
| Size | About 15 KB compressed for 11 days |
| Licence | Data CC BY 4.0. The free endpoint is for **non-commercial use**. Open-Meteo lists ensembles under its Professional plan for commercial use |

### Limits

The free tier allows 600 calls a minute, 5,000 an hour, and 10,000 a day per IP, shared by every Open-Meteo host. Members count as variables: the `X-RateLimit-Cost` header reads **5.1** for this request. Asking for `daily=` highs and lows instead costs 10.2 and gives no hourly range, so the app derives the daily values from the hourly members.

A 429 from any Open-Meteo host pauses them all (`openMeteoClient.js`), so the ensemble is requested only after the forecast has arrived. It is never retried within a load.

### Alternatives considered

| Option | Why not |
| --- | --- |
| NOAA GEFS (`ncep_gefs_seamless`) | 31 members. Cheaper (cost 3.1) and long enough. The best replacement if ECMWF goes away: change `ENSEMBLE_CONFIG.model` |
| DWD ICON-EPS | 7.5 days, short of the timeline |
| Regional ensembles (ICON-D2, MOGREPS-UK, and others) | 2 to 5 days, one region |
| Open-Meteo ensemble mean and `temperature_2m_spread` | Two variables, but only a standard deviation per hour. It cannot show a lopsided range, or the spread of a day's high |
| Several models pooled | Each has its own offset, which would read as uncertainty |

## Data contract

`processEnsemble()` reduces the members to an `EnsembleRange`: `{ low, median, high, members }`, with the 10th and 90th percentiles as bounds. Four outcomes in five should fall inside, if the ensemble is well calibrated.

- `day.hourly[].tempRange`: the range for that hour, as the ensemble has it.
- `day.uncertainty.max` and `.min`: the ranges of the day's high and low, in the app's forecast terms. Each always contains `tempMax` or `tempMin`.

**Alignment.** The request uses the forecast's own first and last dates and `timezone=auto`. Rows are matched on the location-local time strings the forecast uses, so the browser's time zone plays no part. If the two responses carry different UTC offsets (a cached copy across a clock change), the ensemble is not used.

**Daily ranges come from each member's own high and low.** Members peak at different hours, so the percentiles of the hours would understate the day.

**Offset between the models.** The ensemble sees a 25 km cell. The displayed forecast is finer and downscaled. In the New York sample the ensemble's median high was up to 5 °C below the forecast. Drawn as it came, the range would often miss the day's own ring. So the median offset over the forecast days is removed, for highs and lows separately. Whatever disagreement is left is real, and the range is widened to reach the forecast.

## Fallback

No band means "unknown". A confident forecast is a thin band. These never look alike.

| Case | Result |
| --- | --- |
| Request fails, is rate-limited, offline, or takes over 5 s | Cached ranges up to 12 h old, otherwise no band |
| Wrong shape, unit, or time order, or under 20 usable members | Whole payload ignored and not cached |
| Every member identical | Ignored: one run copied is not certainty |
| Value outside -95 to 65 °C, or `null` | That value is dropped. A member with a hole in a day does not count for that day |
| Under 23 hours, or under 20 complete members, in a day | No band on that day |
| Observed days | Never a band |

Nothing here can fail the timeline: the forecast itself is the same with or without it.

**Cache.** Memory only, 3 hours, keyed by location (0.01°) and date range. There is deliberately no service-worker rule for this host: the payload does not say when its run was made, so the app could not tell a day-old copy from a new one.

## Drawing

A warm ribbon sits around the day's high and a cool one around its low, on the temperature scale and in the ring colours the columns already use. Each is brightest at the forecast temperature and fades towards the ends of the range. Narrow ranges are crisp and bright, wide ones tall and faint. The only text is one legend entry, shown when some day has a ribbon.
