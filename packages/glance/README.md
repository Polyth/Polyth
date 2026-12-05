# Glance

> **No widgets.** The Clock, World clock and Weather tiles were removed (their registration had been disabled since 2026-11-10). What stays is the server-side weather route and the pure time-zone/weather parsing below.

A place is `Tokyo`, `new york`, `Asia/Kolkata`, or `Name = zone`
(`Дім = Lisbon`) to give it a name. Cities resolve through the platform's own
`Intl` zone data (`resolveZone` in `src/index.ts`): an IANA id as typed, else
the name under each region prefix. Times use the interface locale's format.

Weather comes from [Open-Meteo](https://open-meteo.com) (no key) through the
package's one route, `GET /api/glance/weather?place=&units=c|f&lang=`
(`src/serverEntry.ts`). The browser never calls Open-Meteo: the server
geocodes the city, then reads the forecast, each request checked by
`@polyth/outbound` (`public-only`, pinned address, 10 s, 256 KiB) and
limited to the two Open-Meteo origins. The city name — never the device's
location — is what leaves Polyth. Answers are cached in memory per Space
(places 24 h, forecasts 15 min, 256 entries). The route is local-only: paired devices are
refused (default-deny). Pure parsing: `src/weather.ts`; network:
`src/weatherService.ts`.

Tests: `test/time.test.ts`, `test/weather.test.ts`.
