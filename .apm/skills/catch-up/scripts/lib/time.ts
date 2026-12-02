export const DAY_MS = 86_400_000

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function localDate(at: Date | number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function localDateTime(at: Date | number): string {
  const d = new Date(at)
  return `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function localIso(at: Date | number): string {
  const d = new Date(at)
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

export function isoMinute(ts: string): string {
  return ts ? ts.slice(0, 16).replace('T', ' ') : '-'
}

export function daysBetween(from: Date | number, to: Date | number): number {
  return Math.floor((new Date(to).getTime() - new Date(from).getTime()) / DAY_MS)
}
