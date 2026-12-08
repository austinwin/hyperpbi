import type { DynamicEChartOption } from "./dynamicChartLayout";

export class DynamicLegend {
    private group?: string;
    private names: string[] = [];
    private authored = new Map<string, boolean>();
    private choices = new Map<string, boolean>();
    private preferred?: string;
    private anchor?: string;
    private single = false;

    update(option: DynamicEChartOption, group: string): DynamicEChartOption {
        const legend = option.legend;
        const single = legend.selectedMode === "single";
        if (this.group !== group || this.single !== single) {
            this.group = group;
            this.single = single;
            this.preferred = this.anchor = undefined;
            this.choices.clear();
        }
        this.names = legend.data;
        this.authored = new Map(Object.entries(legend.selected ?? {}));
        const chosen = single ? (this.preferred && this.names.includes(this.preferred) ? this.preferred
            : this.names.find(name => this.authored.get(name) === true) ?? this.names.find(name => this.authored.get(name) !== false)
                ?? this.names[0]) : undefined;
        const selected = Object.fromEntries(this.names.map(name => [
            name, single ? name === chosen : this.choices.get(name) ?? this.authored.get(name) ?? true,
        ]));
        const scrollDataIndex = this.anchor && this.names.includes(this.anchor)
            ? this.names.indexOf(this.anchor) : legend.scrollDataIndex ?? 0;
        return { ...option, legend: { ...legend, selected, scrollDataIndex } };
    }

    select(selected: Record<string, boolean>): void {
        for (const name of this.names) {
            if (!Object.hasOwn(selected, name)) continue;
            if (this.single) {
                if (selected[name]) this.preferred = name;
            } else if (selected[name] === (this.authored.get(name) ?? true)) {
                this.choices.delete(name);
            } else this.choices.set(name, selected[name]);
        }
    }

    scroll(index: number): void {
        this.anchor = this.names[index];
    }
}
