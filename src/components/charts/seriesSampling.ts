export type SeriesSamplingAlgorithm = "minmax" | "lttb";

export interface OrderedPoints {
    count: number;
    x(index: number): number;
    y(index: number): number;
}

interface Run {
    start: number;
    end: number;
    min: number;
    max: number;
}

/** Allocate one shared budget, scoring capacity after each series' mandatory points. */
export function allocatePointBudget(counts: number[], mandatory: number[], budget: number): number[] {
    const required = mandatory.reduce((sum, count) => sum + count, 0);
    const capacity = counts.reduce((sum, count, index) => sum + count - mandatory[index], 0);
    if (!capacity || budget <= required) return mandatory;
    if (budget >= capacity + required) return counts;
    const available = budget - required;
    let accumulated = 0;
    let allocated = 0;
    return counts.map((count, index) => {
        accumulated += count - mandatory[index];
        const next = Math.floor(available * accumulated / capacity);
        const result = mandatory[index] + next - allocated;
        allocated = next;
        return result;
    });
}

function minMax(points: OrderedPoints, run: Run, count: number, selected: Set<number>): void {
    const buckets = Math.floor(count / 2);
    const length = run.end - run.start - 2;
    for (let bucket = 0; bucket < buckets; bucket++) {
        const start = run.start + 1 + Math.floor(bucket * length / buckets);
        const end = run.start + 1 + Math.floor((bucket + 1) * length / buckets);
        let min = start, max = start;
        let low = points.y(start), high = low;
        for (let index = start + 1; index < end; index++) {
            const value = points.y(index);
            if (value < low) { low = value; min = index; }
            if (value > high) { high = value; max = index; }
        }
        selected.add(min);
        selected.add(max);
    }
}

function largestTriangle(points: OrderedPoints, run: Run, count: number, selected: Set<number>): void {
    const length = run.end - run.start - 2;
    let previous = run.start;
    for (let bucket = 0; bucket < count; bucket++) {
        const start = run.start + 1 + Math.floor(bucket * length / count);
        const end = run.start + 1 + Math.floor((bucket + 1) * length / count);
        const nextEnd = bucket === count - 1 ? run.end : run.start + 1 + Math.floor((bucket + 2) * length / count);
        const x = points.x(previous), y = points.y(previous);
        let sumX = 0, sumY = 0;
        for (let index = end; index < nextEnd; index++) {
            sumX += points.x(index) - x;
            sumY += points.y(index) - y;
        }
        const meanX = sumX / (nextEnd - end), meanY = sumY / (nextEnd - end);
        let largest = -1;
        let next = start;
        for (let index = start; index < end; index++) {
            const area = Math.abs(meanX * (points.y(index) - y) - (points.x(index) - x) * meanY);
            if (area > largest) { largest = area; next = index; }
        }
        selected.add(next);
        previous = next;
    }
}

/** Return original, chronologically ordered indices, including one marker per gap. */
export function sampleSeries(
    points: OrderedPoints, start: number, end: number, budget: number, algorithm: SeriesSamplingAlgorithm,
): number[] {
    if (end - start <= budget) return Array.from({ length: end - start }, (_, offset) => start + offset);
    const runs: Run[] = [];
    const selected = new Set<number>();
    let index = start;
    while (index < end) {
        let low = points.y(index);
        if (!Number.isFinite(low)) {
            selected.add(index++);
            while (index < end && !Number.isFinite(points.y(index))) index++;
            continue;
        }
        const runStart = index;
        let high = low, min = index, max = index;
        for (index++; index < end; index++) {
            const y = points.y(index);
            if (!Number.isFinite(y)) break;
            if (y < low) { low = y; min = index; }
            if (y > high) { high = y; max = index; }
        }
        runs.push({ start: runStart, end: index, min, max });
    }
    if (!Number.isFinite(points.y(end - 1))) selected.add(end - 1);
    const counts = runs.map(run => run.end - run.start);
    const mandatory = runs.map(run => new Set([run.start, run.end - 1, run.min, run.max]).size);
    const allocations = allocatePointBudget(counts, mandatory, budget - selected.size);
    runs.forEach((run, position) => {
        if (allocations[position] >= counts[position]) {
            for (let i = run.start; i < run.end; i++) selected.add(i);
            return;
        }
        selected.add(run.start);
        selected.add(run.end - 1);
        selected.add(run.min);
        selected.add(run.max);
        const remaining = allocations[position] - mandatory[position];
        if (algorithm === "lttb") largestTriangle(points, run, remaining, selected);
        else minMax(points, run, remaining, selected);
    });
    return [...selected].sort((left, right) => left - right);
}

export function pointBound(points: OrderedPoints, value: number, inclusive: boolean): number {
    let low = 0, high = points.count;
    while (low < high) {
        const mid = (low + high) >>> 1;
        const x = points.x(mid);
        if (x < value || inclusive && x === value) low = mid + 1;
        else high = mid;
    }
    return low;
}
