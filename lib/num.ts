// Small numeric/formatting helpers shared across the payload builders.

/** Round to `decimals` decimal places. */
export function round(n: number, decimals: number): number {
    const factor = 10 ** decimals
    return Math.round(n * factor) / factor
}

/** Sum of a number array. */
export function sum(values: number[]): number {
    let total = 0
    for (const v of values) total += v
    return total
}

/** Format m/s as a "M:SS" pace per kilometre. */
export function paceMinPerKm(speed?: number): string | null {
    if (!speed || speed <= 0) return null
    const secPerKm = 1000 / speed
    let min = Math.floor(secPerKm / 60)
    let sec = Math.round(secPerKm % 60)
    if (sec === 60) {
        min += 1
        sec = 0
    }
    return `${min}:${String(sec).padStart(2, "0")}`
}
