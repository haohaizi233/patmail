# PatMail Phase 12.1 Dashboard Architecture

## Layered Frontend Architecture (`patmail-observability-web/src`)

- **App Shell & Routing (`src/app/`)**: `App.vue` (thin entrypoint + login card), `AppShell.vue`, `AppSidebar.vue` (228px expanded / 68px collapsed, 3 collapsible groups), `AppHeader.vue` (context-aware global filters + active chips), `routes.ts` (`createWebHashHistory`, lazy-loaded routes), `navigation.ts`.
- **Pages (`src/pages/`)**:
  - `management/`: `OverviewPage.vue`, `WorkflowEfficiencyPage.vue`, `WorkflowDetailPage.vue`, `DepartmentAnalyticsPage.vue`, `EfficiencyBaselinePage.vue`.
  - `diagnostics/`: `WorkflowRunsPage.vue`, `RunTracePage.vue`, `ErrorAnalyticsPage.vue`, `VersionRegressionPage.vue`.
  - `administration/`: `InstallationHealthPage.vue`, `ReconciliationPage.vue`, `TelemetryPolicyPage.vue`.
- **Reusable Components (`src/components/`)**:
  - `dashboard/`: `MetricCard.vue`, `MetricTrend.vue`, `KpiGrid.vue`, `DataQualityBanner.vue`, `InsightPanel.vue`, `WorkflowRanking.vue`, `BusinessVolumeGrid.vue`.
  - `charts/`: `BaseChart.vue`, `SparklineChart.vue`, `TimeSeriesChart.vue`, `StackedBarChart.vue`, `DistributionChart.vue`, `HeatmapChart.vue`, `RunWaterfallChart.vue`.
  - `filters/`: `GlobalFilterBar.vue`, `DateRangePicker.vue`, `WorkflowSelector.vue`, `ActiveFilterChips.vue`.
  - `common/`: `StatusBadge.vue`, `EmptyState.vue`, `ErrorState.vue`, `LoadingSkeleton.vue`, `DetailDrawer.vue`, `CopyButton.vue`, `MetricDefinition.vue`, `Pagination.vue`.
- **Composables (`src/composables/`)**: `useSession`, `usePermissions`, `useDashboardFilters`, `useDrilldown`, `useRequestCancellation`, `useChart` (tree-shaken `echarts/core` + `CanvasRenderer` + `ResizeObserver` + automatic `dispose()`), `useCatalog`.
- **Services (`src/services/`)**: `api-client.ts`, `overview-api.ts`, `analytics-api.ts`, `diagnostics-api.ts`, `administration-api.ts`, plus backward-compatible `api.ts` catalog cache & types.
- **Models & Pure Utils (`src/models/`, `src/utils/`)**: Strict TypeScript interfaces; pure testable `waterfall-layout.ts`, `diagnostic-rules.ts`, `metric-semantics.ts`, `report-date.ts`, `chart-format.ts`, `number-format.ts`, `duration-format.ts`.

## Code Splitting & Bundle Hygiene

`vite.config.ts` separates `echarts` and `vue-vendor` into dedicated chunks and lazy-loads every route component. No `chunkSizeWarningLimit` suppression is used.
