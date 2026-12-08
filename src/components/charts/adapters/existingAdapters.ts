import type { EChartsCoreOption } from "echarts/core";
import { aggregateValue } from "../../../data/aggregations";
import type { AdvancedChartComponent, CategoryChartComponent, GaugeChartComponent, ScatterChartComponent } from "../../../schema/hyperpbiSchema";
import { categoricalColor } from "../../../utils/colors";
import { mergeSafeEChartOptions } from "../safeEChartOptions";
import type { ChartAdapter, ChartDatumBinding } from "./types";
import { buildDynamicSeries } from "./dynamicSeriesAdapter";
import { baseOption, bindingWithLineage, groupRows, scaleScatterPointSizes, semanticResult, sourceIndices, useMatchingTooltipFormatter } from "./shared";

export const categoryAdapter: ChartAdapter<CategoryChartComponent> = {
    type:"barChart", fields:component=>[component.category,component.measure].filter((field):field is string=>Boolean(field)),
    build(component,rows,context){const grouped=component.category?groupRows(rows,component.category,component.measure,component.aggregation):[];const horizontal=component.type==="horizontalBarChart";const pie=component.type==="pieChart"||component.type==="donutChart";const bindings=grouped.map((group,dataIndex)=>bindingWithLineage({seriesIndex:0,dataIndex,field:component.category,value:group.rawKey},group.rows,context));let option:EChartsCoreOption;
        if(pie)option={...baseOption(context),legend:{bottom:0},series:[{type:"pie",selectedMode:"multiple",radius:component.type==="donutChart"?["45%","72%"]:"72%",data:grouped.map(item=>({name:item.key,value:item.value,itemStyle:{color:categoricalColor(item.key)}})),label:{show:grouped.length<=12}}]};
        else if(component.type==="heatmap")option={...baseOption(context),xAxis:{type:"category",data:grouped.map(item=>item.key)},yAxis:{type:"category",data:[component.measure??"Value"]},visualMap:{min:0,max:grouped.reduce((max, item) => Math.max(max, item.value), 1),orient:"horizontal",bottom:0},series:[{type:"heatmap",selectedMode:"multiple",data:grouped.map((item,index)=>[index,0,item.value])}]};
        else {const type=component.type==="lineChart"||component.type==="areaChart"?"line":"bar";option={...baseOption(context),xAxis:horizontal?{type:"value"}:{type:"category",data:grouped.map(item=>item.key),axisLabel:{hideOverlap:true}},yAxis:horizontal?{type:"category",data:grouped.map(item=>item.key),axisLabel:{hideOverlap:true}}:{type:"value"},series:[{type,selectedMode:"multiple",data:grouped.map(item=>item.value),areaStyle:component.type==="areaChart"?{}:undefined,smooth:component.type==="lineChart"||component.type==="areaChart",itemStyle:{color:context.theme.primary}}]};}
        return semanticResult(option,component,bindings);
    }
};

export const scatterAdapter: ChartAdapter<ScatterChartComponent>={type:"scatterChart",fields:component=>[component.x,component.y,component.pointSize].filter((field):field is string=>Boolean(field)),build(component,rows,context){const valid=rows.filter(row=>Number.isFinite(Number(row[component.x??""]))&&Number.isFinite(Number(row[component.y??""])));const sizes=component.pointSize?scaleScatterPointSizes(valid.map(row=>Number(row[component.pointSize!]))):valid.map(()=>12);return semanticResult({...baseOption(context),xAxis:{type:"value"},yAxis:{type:"value"},series:[{type:"scatter",selectedMode:"multiple",data:valid.map((row,index)=>({value:[Number(row[component.x??""]),Number(row[component.y??""])],symbolSize:sizes[index]}))}]},component,valid.map((row,dataIndex)=>({seriesIndex:0,dataIndex,sourceRowIndices:sourceIndices([row],context),field:component.interaction?.field,value:component.interaction?.field?row[component.interaction.field]:undefined})));}};
export const gaugeAdapter: ChartAdapter<GaugeChartComponent>={type:"gauge",fields:component=>[component.measure].filter((field):field is string=>Boolean(field)),build(component,rows,context){const value=Number(aggregateValue(rows,component.measure,component.aggregation??"avg")??0);return semanticResult({...baseOption(context),series:[{type:"gauge",selectedMode:"multiple",data:[{value,name:component.title}],detail:{fontSize:18},progress:{show:true}}]},component,[{seriesIndex:0,dataIndex:0,sourceRowIndices:sourceIndices(rows,context),field:component.measure,value}]);}};
export const advancedAdapter: ChartAdapter<AdvancedChartComponent> = {
    type: "advancedChart",
    fields(component) {
        const dynamic = component.seriesBy;
        return dynamic ? [dynamic.field, dynamic.x, dynamic.y]
            : [component.category, component.measure, component.x, component.y, component.pointSize]
                .filter((field): field is string => Boolean(field));
    },
    build(component, rows, context) {
        if (component.seriesBy) return buildDynamicSeries(component, rows, context);
        const limit = component.maxDataRows ?? 30_000;
        const displayed = rows.length > limit ? rows.slice(0, limit) : rows;
        const { option, warnings } = mergeSafeEChartOptions({ ...baseOption(context), dataset: { source: displayed } }, component.options);
        if (rows.length > displayed.length) warnings.push(`Showing ${displayed.length.toLocaleString()} of ${rows.length.toLocaleString()} rows: the configured chart data limit is active.`);
        const seriesCount = Math.max(1, Array.isArray(option.series) ? option.series.length : 1);
        const bindingAt = (seriesIndex: number, dataIndex: number): ChartDatumBinding | undefined => {
            const row = displayed[dataIndex];
            if (context.buildBindings === false || !row || seriesIndex < 0 || seriesIndex >= seriesCount) return undefined;
            return bindingWithLineage({
                seriesIndex, dataIndex, field: component.category, value: component.category ? row[component.category] : undefined,
            }, [row], context);
        };
        return {
            option: useMatchingTooltipFormatter(option), warnings, bindingAt,
            // Static charts have always associated the same raw dataset row
            // with each series index. Range actions only need that lineage once.
            get bindings() { return context.buildBindings === false ? [] : displayed.map((_, index) => bindingAt(0, index)!); },
            selectedBindings(selected) {
                return context.buildBindings === false ? [] : displayed.flatMap((_, index) => {
                    const binding = bindingAt(0, index)!;
                    if (!binding.sourceRowIndices.some(source => selected.has(source))) return [];
                    return Array.from({ length: seriesCount }, (_, seriesIndex) => ({ ...binding, seriesIndex }));
                });
            },
        };
    },
};
