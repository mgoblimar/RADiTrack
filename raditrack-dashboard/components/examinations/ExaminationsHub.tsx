"use client";

import { manilaIsoDate } from "@/lib/app-time-zone";
import { BACKLOG_AGE_GROUPS, type BacklogAgeKey } from "@/lib/backlog-age";
import {
  useState,
  useTransition,
  useEffect,
  useCallback,
  useRef,
} from "react";

import {
  Search,
  CheckCircle2,
  Clock,
  Layers,
  ChevronDown,
  X,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";

import { ExportCsvButton } from "@/components/staff/ExportCsvButton";
import { ImportExamsButton } from "@/components/examinations/ImportExamsDialog";
import { EditExamDialog } from "@/components/dashboard/EditExamDialog";
import { DeleteExamDialog } from "@/components/dashboard/DeleteExamDialog";
import { ExamCardList } from "@/components/examinations/ExamCardList";

import {
  fetchFilteredExaminationsAction,
  signOffReportAction,
  type FilteredExaminationsResult,
  type SlaStatusFilter,
} from "@/app/actions";

import { notifyDatabaseChanged } from "@/lib/broadcast";
import type { PendingReadingQueueItem } from "@/lib/dashboard-types";

import {
  MODALITY_CONFIG,
  ModalityCode,
  TriageLevel,
} from "@/lib/enums";

interface ExaminationsHubProps {
  queue: PendingReadingQueueItem[];
  finalizedCount: number;
  /** The signed-in doctor's modalities; the list starts filtered to them. Empty = all. */
  defaultModalities?: readonly string[];
  /** Administrators can import, edit and delete exams; everyone can sign. */
  canManageExams?: boolean;
}

type StatusTab = "backlog" | "finalized" | "all";

type DatePreset =
  | "all"
  | "today"
  | "week"
  | "month"
  | "year"
  | "custom";

const ALL_MODALITIES: ModalityCode[] = [
  ModalityCode.XRAY,
  ModalityCode.MAMMO,
  ModalityCode.US,
  ModalityCode.CT,
  ModalityCode.MRI,
];

const ALL_CATEGORIES: TriageLevel[] = [
  TriageLevel.OPD,
  TriageLevel.ER,
  TriageLevel.IN,
];

const SLA_STATUS_OPTIONS: {
  key: SlaStatusFilter;
  label: string;
  description: string;
}[] = [
  { key: "all", label: "Any SLA status", description: "No SLA filter" },
  { key: "breached", label: "Signed late (breached)", description: "Signed reports whose turnaround exceeded the SLA target" },
  { key: "overdue", label: "Past SLA, still unsigned", description: "Exams still waiting for a report and already past the SLA target" },
];

/** Rows per page in the Examinations list. */
const PAGE_SIZE = 50;

/** Wait this long after typing stops before searching. */
const SEARCH_DELAY_MS = 300;

const pagerButtonClass =
  "inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[#DDE3F2] bg-white text-qc-blue shadow-sm transition-all hover:-translate-y-0.5 hover:bg-qc-blue/[0.04] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-qc-blue/[0.12] disabled:pointer-events-none disabled:opacity-40";

export function ExaminationsHub({
  queue,
  finalizedCount: initialFinalizedCount,
  defaultModalities = [],
  canManageExams = false,
}: ExaminationsHubProps) {
  const startingModalities =
    defaultModalities.length > 0
      ? [...defaultModalities]
      : ALL_MODALITIES;

  /* =========================================================
     State
  ========================================================= */

  const [statusTab, setStatusTab] =
    useState<StatusTab>("backlog");

  const [datePreset, setDatePreset] =
    useState<DatePreset>("all");

  const todayStr = manilaIsoDate();

  const [startDate, setStartDate] =
    useState<string>(todayStr);

  const [endDate, setEndDate] =
    useState<string>(todayStr);

  const [selectedModalities, setSelectedModalities] =
    useState<string[]>(startingModalities);

  const [selectedCategories, setSelectedCategories] =
    useState<string[]>(ALL_CATEGORIES);

  const [searchTerm, setSearchTerm] =
    useState<string>("");

  // Searches once typing pauses, not on every keystroke.
  const [debouncedSearch, setDebouncedSearch] =
    useState<string>("");

  useEffect(() => {
    const timer = setTimeout(
      () => setDebouncedSearch(searchTerm.trim()),
      SEARCH_DELAY_MS,
    );

    return () => clearTimeout(timer);
  }, [searchTerm]);

  // CAL-18: show only exams that have waited this long since completion.
  const [backlogAge, setBacklogAge] =
    useState<BacklogAgeKey | "all">("all");

  const [slaStatus, setSlaStatus] =
    useState<SlaStatusFilter>("all");

  const [result, setResult] =
    useState<FilteredExaminationsResult | null>(null);

  const [isPending, startTransition] =
    useTransition();

  const [isFilterOpen, setIsFilterOpen] =
    useState(false);

  const filterKey = JSON.stringify([
    statusTab,
    datePreset,
    startDate,
    endDate,
    selectedModalities,
    selectedCategories,
    debouncedSearch,
    backlogAge,
    slaStatus,
  ]);

  const [pageState, setPageState] = useState({
    key: filterKey,
    page: 1,
  });

  if (pageState.key !== filterKey) {
    setPageState({ key: filterKey, page: 1 });
  }

  const page =
    pageState.key === filterKey ? pageState.page : 1;

  const resultsRef = useRef<HTMLElement>(null);

  // Only the newest request may update the list (fast paging or typing).
  const latestRequestRef = useRef(0);

  const filterRef = useRef<HTMLDivElement>(null);

  /* =========================================================
     Close filter popover
  ========================================================= */

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        filterRef.current &&
        !filterRef.current.contains(event.target as Node)
      ) {
        setIsFilterOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsFilterOpen(false);
      }
    };

    if (isFilterOpen) {
      document.addEventListener(
        "mousedown",
        handleClickOutside,
      );

      document.addEventListener(
        "keydown",
        handleKeyDown,
      );
    }

    return () => {
      document.removeEventListener(
        "mousedown",
        handleClickOutside,
      );

      document.removeEventListener(
        "keydown",
        handleKeyDown,
      );
    };
  }, [isFilterOpen]);

  /* =========================================================
     Modality & Patient Category Selection Helpers
  ========================================================= */

  const isAllModalitiesSelected =
    selectedModalities.length === ALL_MODALITIES.length;

  const toggleAllModalities = () => {
    if (isAllModalitiesSelected) {
      setSelectedModalities([]);
    } else {
      setSelectedModalities(ALL_MODALITIES);
    }
  };

  const toggleModality = (code: string) => {
    setSelectedModalities((prev) =>
      prev.includes(code)
        ? prev.filter((c) => c !== code)
        : [...prev, code],
    );
  };

  const isAllCategoriesSelected =
    selectedCategories.length === ALL_CATEGORIES.length;

  const toggleAllCategories = () => {
    if (isAllCategoriesSelected) {
      setSelectedCategories([]);
    } else {
      setSelectedCategories(ALL_CATEGORIES);
    }
  };

  const toggleCategory = (level: string) => {
    setSelectedCategories((prev) =>
      prev.includes(level)
        ? prev.filter((c) => c !== level)
        : [...prev, level],
    );
  };

  /* =========================================================
     Load examinations
  ========================================================= */

  const loadExaminations = useCallback(() => {
    const requestId = ++latestRequestRef.current;

    startTransition(async () => {
      try {
        const data = await fetchFilteredExaminationsAction({
          statusType: statusTab,
          datePreset,
          startDate:
            datePreset === "custom"
              ? startDate
              : undefined,
          endDate:
            datePreset === "custom"
              ? endDate
              : undefined,
          modalityCodes: isAllModalitiesSelected
            ? ["ALL"]
            : selectedModalities,
          patientCategories: isAllCategoriesSelected
            ? ["ALL"]
            : selectedCategories,
          searchTerm: debouncedSearch,
          backlogAge,
          slaStatus,
          page,
          pageSize: PAGE_SIZE,
        });

        if (requestId !== latestRequestRef.current) return;

        // A sign-off can empty the last page: show the new last page instead.
        if (data.items.length === 0 && data.totalCount > 0 && data.page > 1) {
          setPageState({
            key: filterKey,
            page: Math.ceil(data.totalCount / data.pageSize),
          });
          return;
        }

        setResult(data);
      } catch (error) {
        console.error(
          "Failed to load examinations:",
          error,
        );
      }
    });
  }, [
    statusTab,
    datePreset,
    startDate,
    endDate,
    isAllModalitiesSelected,
    selectedModalities,
    isAllCategoriesSelected,
    selectedCategories,
    debouncedSearch,
    backlogAge,
    slaStatus,
    page,
    filterKey,
  ]);

  useEffect(() => {
    loadExaminations();
  }, [loadExaminations]);

  /* =========================================================
     Reset filters
  ========================================================= */

  const handleResetFilters = () => {
    setDatePreset("all");
    setSelectedModalities(ALL_MODALITIES);
    setSelectedCategories(ALL_CATEGORIES);
    setSearchTerm("");
    setDebouncedSearch("");
    setBacklogAge("all");
    setSlaStatus("all");
    setStartDate(todayStr);
    setEndDate(todayStr);
    setIsFilterOpen(false);
  };

  /* =========================================================
     Results
  ========================================================= */

  const items = result?.items ?? [];

  const matchingCount = result?.totalCount ?? items.length;
  const pageCount = Math.max(
    1,
    Math.ceil(matchingCount / (result?.pageSize ?? PAGE_SIZE)),
  );
  const firstShown =
    items.length > 0
      ? ((result?.page ?? 1) - 1) * (result?.pageSize ?? PAGE_SIZE) + 1
      : 0;
  const lastShown = firstShown > 0 ? firstShown + items.length - 1 : 0;

  const goToPage = (nextPage: number) => {
    setPageState({ key: filterKey, page: nextPage });
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    resultsRef.current?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
  };

  // Counts cover every status for the current filters, so the tab badges
  // always add up: All = Finalized + Backlog.
  const summary = result?.summary ?? {
    totalCount: initialFinalizedCount + queue.length,
    totalFinalized: initialFinalizedCount,
    totalBacklog: queue.length,
    avgTatMinutes: 0,
    avgTatHours: 0,
    totalBreached: 0,
    totalOverdue: 0,
  };

  // Red badge for the open tab: overdue waiting exams and/or breached reports.
  // Each part is a shortcut into the SLA filter.
  const slaAlerts: { key: Exclude<SlaStatusFilter, "all">; text: string }[] = [
    ...(statusTab !== "finalized" && summary.totalOverdue > 0
      ? [{ key: "overdue" as const, text: `${summary.totalOverdue} past SLA, still unsigned` }]
      : []),
    ...(statusTab !== "backlog" && summary.totalBreached > 0
      ? [{ key: "breached" as const, text: `${summary.totalBreached} signed late (SLA breached)` }]
      : []),
  ];

  // Picking an SLA status moves to a tab where it can match:
  // breached exams are signed, overdue exams are not.
  const chooseSlaStatus = (next: SlaStatusFilter) => {
    setSlaStatus(next);
    if (next === "breached" && statusTab === "backlog") setStatusTab("finalized");
    if (next === "breached") setBacklogAge("all");
    if (next === "overdue" && statusTab === "finalized") setStatusTab("backlog");
  };

  const changeStatusTab = (next: StatusTab) => {
    setStatusTab(next);
    if (next === "backlog" && slaStatus === "breached") setSlaStatus("all");
    if (next === "finalized" && slaStatus === "overdue") setSlaStatus("all");
  };

  const renderSlaAlertButtons = () =>
    slaAlerts.map((alert, index) => (
      <span key={alert.key} className="inline-flex items-center gap-1">
        {index > 0 && <span aria-hidden="true">·</span>}
        <button
          type="button"
          onClick={() => chooseSlaStatus(slaStatus === alert.key ? "all" : alert.key)}
          aria-pressed={slaStatus === alert.key}
          title={slaStatus === alert.key ? "Show every exam again" : "Show only these exams"}
          className="rounded underline decoration-dotted underline-offset-2 hover:text-qc-navy focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-qc-red"
        >
          {alert.text}
        </button>
      </span>
    ));

  /* =========================================================
     Display helpers
  ========================================================= */

  const getTriageBadgeClass = (level: string) => {
    switch (level) {
      case TriageLevel.ER:
        return "border-red-200 bg-red-50 text-qc-red";

      case TriageLevel.IN:
        return "border-qc-blue/15 bg-qc-blue/5 text-qc-blue";

      case TriageLevel.OPD:
        return "border-border bg-background text-muted-foreground";

      default:
        return "border-border bg-background text-muted-foreground";
    }
  };

  const getStatusBadgeClass = (isFinalized: boolean) => {
    return isFinalized
      ? "border-qc-blue/15 bg-qc-blue/5 text-qc-blue"
      : "border-qc-orange/20 bg-orange-50 text-qc-orange";
  };

  const isDateFiltered = datePreset !== "all";
  const isModalityFiltered = !isAllModalitiesSelected;
  const isCategoryFiltered = !isAllCategoriesSelected;
  const isSearchFiltered = searchTerm.trim() !== "";
  const isAgeFiltered = backlogAge !== "all";
  const isSlaFiltered = slaStatus !== "all";
  const ageCounts = result?.summary.backlogAges;

  const hasActiveFilters =
    isDateFiltered ||
    isModalityFiltered ||
    isCategoryFiltered ||
    isSearchFiltered ||
    isAgeFiltered ||
    isSlaFiltered;

  const activeFilterCount =
    (isDateFiltered ? 1 : 0) +
    (isModalityFiltered ? 1 : 0) +
    (isCategoryFiltered ? 1 : 0) +
    (isSearchFiltered ? 1 : 0) +
    (isAgeFiltered ? 1 : 0) +
    (isSlaFiltered ? 1 : 0);

  const datePresets: {
    id: DatePreset;
    label: string;
  }[] = [
    {
      id: "all",
      label: "All dates",
    },
    {
      id: "today",
      label: "Today",
    },
    {
      id: "week",
      label: "This week",
    },
    {
      id: "month",
      label: "This month",
    },
    {
      id: "year",
      label: "This year",
    },
    {
      id: "custom",
      label: "Custom",
    },
  ];

  /* =========================================================
     Render
  ========================================================= */

  return (
    <div className="space-y-5">
      {/* =====================================================
          OPERATIONS CONTROL BAR
      ===================================================== */}

      <section className="overflow-visible rounded-[28px] border border-[#DDE3F2] bg-[#FBFCFF] shadow-[0_4px_18px_rgba(0,53,122,0.05)]">
        <div className="relative overflow-visible">
          {/* Soft header glow */}
          <div className="pointer-events-none absolute -right-10 -top-14 h-36 w-36 rounded-full bg-qc-yellow/10 blur-xl" />

          <div className="relative flex flex-col gap-3 p-3 sm:p-4">
            {/* =================================================
                STATUS SWITCHER
            ================================================= */}

            <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
              <div className="flex min-w-0 xl:shrink-0">
                <div className="flex w-full overflow-x-auto rounded-2xl border border-[#E2E7F1] bg-[#F7F9FC] p-1 [scrollbar-width:none] xl:w-fit xl:overflow-visible">
                  {/* Backlog */}
                  <button
                    type="button"
                    onClick={() => changeStatusTab("backlog")}
                    className={`group flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 py-2.5 text-xs font-extrabold transition-all duration-200 sm:min-w-[118px] sm:flex-none sm:gap-2 sm:px-3.5 ${
                      statusTab === "backlog"
                        ? "bg-qc-navy text-white shadow-[0_5px_14px_rgba(5,14,64,0.14)]"
                        : "text-muted-foreground hover:bg-white hover:text-qc-navy"
                    }`}
                  >
                    <Clock
                      className={`h-3.5 w-3.5 ${
                        statusTab === "backlog"
                          ? "text-qc-yellow"
                          : "text-current"
                      }`}
                    />

                    <span>Backlog</span>

                    <span
                      className={`rounded-full px-1.5 py-0.5 text-xs ${
                        statusTab === "backlog"
                          ? "bg-white/10 text-white"
                          : "bg-white text-muted-foreground"
                      }`}
                    >
                      {summary.totalBacklog}
                    </span>
                  </button>

                  {/* Finalized */}
                  <button
                    type="button"
                    onClick={() => changeStatusTab("finalized")}
                    className={`group flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 py-2.5 text-xs font-extrabold transition-all duration-200 sm:min-w-[118px] sm:flex-none sm:gap-2 sm:px-3.5 ${
                      statusTab === "finalized"
                        ? "bg-qc-navy text-white shadow-[0_5px_14px_rgba(5,14,64,0.14)]"
                        : "text-muted-foreground hover:bg-white hover:text-qc-navy"
                    }`}
                  >
                    <CheckCircle2
                      className={`h-3.5 w-3.5 ${
                        statusTab === "finalized"
                          ? "text-qc-yellow"
                          : "text-current"
                      }`}
                    />

                    <span>Finalized</span>

                    <span
                      className={`rounded-full px-1.5 py-0.5 text-xs ${
                        statusTab === "finalized"
                          ? "bg-white/10 text-white"
                          : "bg-white text-muted-foreground"
                      }`}
                    >
                      {summary.totalFinalized}
                    </span>
                  </button>

                  {/* All */}
                  <button
                    type="button"
                    onClick={() => changeStatusTab("all")}
                    className={`group flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 py-2.5 text-xs font-extrabold transition-all duration-200 sm:min-w-[118px] sm:flex-none sm:gap-2 sm:px-3.5 ${
                      statusTab === "all"
                        ? "bg-qc-navy text-white shadow-[0_5px_14px_rgba(5,14,64,0.14)]"
                        : "text-muted-foreground hover:bg-white hover:text-qc-navy"
                    }`}
                  >
                    <Layers
                      className={`h-3.5 w-3.5 ${
                        statusTab === "all"
                          ? "text-qc-yellow"
                          : "text-current"
                      }`}
                    />

                    <span>All</span>

                    <span
                      className={`rounded-full px-1.5 py-0.5 text-xs ${
                        statusTab === "all"
                          ? "bg-white/10 text-white"
                          : "bg-white text-muted-foreground"
                      }`}
                    >
                      {summary.totalCount}
                    </span>
                  </button>
                </div>
              </div>

              {/* =================================================
                  SEARCH / FILTER / EXPORT
              ================================================= */}

              <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-center xl:w-auto">
                {/* Search */}
                <div className="relative min-w-0 flex-1 sm:min-w-[200px] xl:w-[240px] xl:flex-none">
                  <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />

                  <input
                    type="text"
                    placeholder="Search accession ID"
                    value={searchTerm}
                    onChange={(event) =>
                      setSearchTerm(event.target.value)
                    }
                    className="h-10 w-full rounded-2xl border border-[#DDE3F2] bg-white pl-10 pr-4 text-xs font-semibold text-qc-navy outline-none transition-all placeholder:text-muted-foreground focus:border-qc-blue/30 focus:ring-4 focus:ring-qc-blue/[0.07]"
                  />
                </div>

                {/* Filters */}
                <div
                  className="relative"
                  ref={filterRef}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setIsFilterOpen((previous) => !previous)
                    }
                    className={`flex h-10 w-full items-center justify-center gap-2 rounded-2xl border px-3.5 text-xs font-extrabold transition-all sm:w-auto ${
                      isFilterOpen || hasActiveFilters
                        ? "border-qc-blue/20 bg-qc-blue/5 text-qc-blue"
                        : "border-[#DDE3F2] bg-white text-muted-foreground hover:border-qc-blue/15 hover:bg-qc-blue/[0.03] hover:text-qc-blue"
                    }`}
                    aria-expanded={isFilterOpen}
                    aria-haspopup="dialog"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />

                    <span>Filters</span>

                    {activeFilterCount > 0 && (
                      <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-qc-orange px-1 text-xs font-black text-white">
                        {activeFilterCount}
                      </span>
                    )}

                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform duration-200 ${
                        isFilterOpen ? "rotate-180" : ""
                      }`}
                    />
                  </button>

                  {/* =================================================
                      FILTER POPOVER
                  ================================================= */}

                  {isFilterOpen && (
                    <div className="absolute right-0 top-full z-50 mt-2 max-h-[85vh] w-[320px] overflow-y-auto rounded-[24px] border border-[#DDE3F2] bg-white shadow-[0_22px_55px_rgba(5,14,64,0.16)] animate-in fade-in zoom-in-95 duration-150 sm:w-[420px]">
                      <div className="sticky top-0 z-10 overflow-hidden border-b border-[#E7EAF1] bg-[linear-gradient(110deg,#F9FAFE_0%,#F5F8FF_60%,#FFF9E9_100%)] px-4 py-3.5 backdrop-blur-md">
                        <div className="pointer-events-none absolute -right-5 -top-7 h-20 w-20 rounded-full bg-qc-yellow/10" />

                        <div className="relative flex items-center justify-between">
                          <div>
                            <p className="text-sm font-extrabold text-qc-navy">
                              Refine results
                            </p>

                            <p className="text-xs text-muted-foreground">
                              Filter by date, modality, patient category & waiting time
                            </p>
                          </div>

                          <button
                            type="button"
                            onClick={() => setIsFilterOpen(false)}
                            className="flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-white hover:text-qc-navy"
                            aria-label="Close filters"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="space-y-4 p-4">
                        {/* 1. Date Presets */}
                        <div>
                          <div className="mb-2">
                            <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-muted-foreground">
                              Date Range
                            </span>
                          </div>

                          <div className="grid grid-cols-3 gap-1.5">
                            {datePresets.map((preset) => (
                              <button
                                key={preset.id}
                                type="button"
                                onClick={() =>
                                  setDatePreset(preset.id)
                                }
                                className={`rounded-xl border px-2.5 py-2 text-[13px] font-bold transition-all ${
                                  datePreset === preset.id
                                    ? "border-qc-blue bg-qc-blue text-white shadow-sm"
                                    : "border-border bg-[#FAFBFD] text-muted-foreground hover:border-qc-blue/15 hover:bg-qc-blue/[0.04] hover:text-qc-blue"
                                }`}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* 2. Modality Checkboxes */}
                        <div className="border-t border-[#EAEFF8] pt-3.5">
                          <div className="mb-2 flex items-center justify-between">
                            <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-muted-foreground">
                              Modalities
                            </span>

                            <span className="text-xs font-semibold text-muted-foreground">
                              {selectedModalities.length}/{ALL_MODALITIES.length} selected
                            </span>
                          </div>

                          {/* Master All Modalities Checkbox */}
                          <label
                            className={`mb-2 flex cursor-pointer items-center gap-2.5 rounded-xl border p-2 text-xs font-extrabold transition-all ${
                              isAllModalitiesSelected
                                ? "border-qc-blue/30 bg-qc-blue/10 text-qc-blue"
                                : "border-border bg-[#FAFBFD] text-slate-600 hover:bg-qc-blue/[0.03]"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isAllModalitiesSelected}
                              onChange={toggleAllModalities}
                              className="h-4 w-4 cursor-pointer rounded border-slate-300 text-qc-blue focus:ring-qc-blue/20 accent-qc-blue"
                            />

                            <span className="flex-1">
                              All modalities
                            </span>

                            <span className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-bold text-slate-500">
                              ALL
                            </span>
                          </label>

                          {/* Individual Modality Checkboxes */}
                          <div className="space-y-1.5">
                            {ALL_MODALITIES.map((code) => {
                              const isChecked =
                                selectedModalities.includes(code);

                              const config = MODALITY_CONFIG[code];

                              return (
                                <label
                                  key={code}
                                  className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-2.5 py-2 text-xs font-semibold transition-all ${
                                    isChecked
                                      ? "border-qc-blue/25 bg-qc-blue/[0.04] text-qc-navy shadow-xs"
                                      : "border-border/80 bg-[#FAFBFD] text-slate-500 hover:border-qc-blue/15 hover:bg-qc-blue/[0.02]"
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() =>
                                      toggleModality(code)
                                    }
                                    className="h-4 w-4 cursor-pointer rounded border-slate-300 text-qc-blue focus:ring-qc-blue/20 accent-qc-blue"
                                  />

                                  <span className="flex-1 font-bold">
                                    {config?.name ?? code}
                                  </span>

                                  <span className="shrink-0 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-mono font-extrabold text-slate-500">
                                    {code}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>

                        {/* 3. Patient Category Checkboxes */}
                        <div className="border-t border-[#EAEFF8] pt-3.5">
                          <div className="mb-2 flex items-center justify-between">
                            <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-muted-foreground">
                              Patient Category
                            </span>

                            <span className="text-xs font-semibold text-muted-foreground">
                              {selectedCategories.length}/{ALL_CATEGORIES.length} selected
                            </span>
                          </div>

                          {/* Master All Categories Checkbox */}
                          <label
                            className={`mb-2 flex cursor-pointer items-center gap-2.5 rounded-xl border p-2 text-xs font-extrabold transition-all ${
                              isAllCategoriesSelected
                                ? "border-qc-blue/30 bg-qc-blue/10 text-qc-blue"
                                : "border-border bg-[#FAFBFD] text-slate-600 hover:bg-qc-blue/[0.03]"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isAllCategoriesSelected}
                              onChange={toggleAllCategories}
                              className="h-4 w-4 cursor-pointer rounded border-slate-300 text-qc-blue focus:ring-qc-blue/20 accent-qc-blue"
                            />

                            <span className="flex-1">
                              All patient categories
                            </span>

                            <span className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-bold text-slate-500">
                              ALL
                            </span>
                          </label>

                          {/* Individual Category Checkboxes */}
                          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                            {ALL_CATEGORIES.map((cat) => {
                              const isChecked =
                                selectedCategories.includes(cat);

                              return (
                                <label
                                  key={cat}
                                  className={`flex cursor-pointer items-center gap-2 rounded-xl border p-2 text-xs font-bold transition-all ${
                                    isChecked
                                      ? "border-qc-blue/30 bg-qc-blue/5 text-qc-navy shadow-xs"
                                      : "border-border/80 bg-[#FAFBFD] text-slate-500 hover:border-qc-blue/15 hover:bg-qc-blue/[0.02]"
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() =>
                                      toggleCategory(cat)
                                    }
                                    className="h-4 w-4 cursor-pointer rounded border-slate-300 text-qc-blue focus:ring-qc-blue/20 accent-qc-blue"
                                  />

                                  <div className="flex min-w-0 flex-col">
                                    <span className="font-extrabold text-qc-navy">
                                      {cat}
                                    </span>

                                    <span className="truncate text-xs text-muted-foreground">
                                      {cat === TriageLevel.OPD
                                        ? "Outpatient"
                                        : cat === TriageLevel.ER
                                          ? "Emergency"
                                          : "Inpatient"}
                                    </span>
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        </div>

                        {/* 4. Waiting time (CAL-18) */}
                        <div className="border-t border-[#EAEFF8] pt-3.5">
                          <div className="mb-1">
                            <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-muted-foreground">
                              Waiting time
                            </span>
                          </div>
                          <p className="mb-2 text-xs text-muted-foreground">
                            Time since the exam was completed, for exams still waiting for a report.
                          </p>
                          <div className="grid grid-cols-2 gap-1.5">
                            {[{ key: "all" as const, label: "Any waiting time", description: "No waiting-time filter" }, ...BACKLOG_AGE_GROUPS].map((group) => {
                              const isSelected = backlogAge === group.key;
                              const count = group.key === "all" ? undefined : ageCounts?.[group.key];
                              return (
                                <button
                                  key={group.key}
                                  type="button"
                                  title={group.description}
                                  aria-pressed={isSelected}
                                  onClick={() => {
                                    setBacklogAge(group.key);
                                    // Waiting exams are unsigned, so they are never "signed late".
                                    if (group.key !== "all" && slaStatus === "breached") setSlaStatus("all");
                                  }}
                                  className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left text-xs font-bold transition-all ${
                                    isSelected
                                      ? "border-qc-blue/30 bg-qc-blue/10 text-qc-blue"
                                      : "border-border/80 bg-[#FAFBFD] text-slate-600 hover:border-qc-blue/15 hover:bg-qc-blue/[0.02]"
                                  }`}
                                >
                                  <span>{group.label}</span>
                                  {count !== undefined && (
                                    <span className={`font-extrabold ${count > 0 ? "text-qc-orange" : "text-muted-foreground"}`}>{count}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* 5. SLA status */}
                        <div className="border-t border-[#EAEFF8] pt-3.5">
                          <div className="mb-1">
                            <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-muted-foreground">
                              SLA status
                            </span>
                          </div>
                          <p className="mb-2 text-xs text-muted-foreground">
                            Exams that missed their turnaround target.
                          </p>
                          <div className="grid grid-cols-1 gap-1.5">
                            {SLA_STATUS_OPTIONS.map((option) => {
                              const isSelected = slaStatus === option.key;
                              const count =
                                option.key === "breached"
                                  ? summary.totalBreached
                                  : option.key === "overdue"
                                    ? summary.totalOverdue
                                    : undefined;
                              return (
                                <button
                                  key={option.key}
                                  type="button"
                                  title={option.description}
                                  aria-pressed={isSelected}
                                  onClick={() => chooseSlaStatus(option.key)}
                                  className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left text-xs font-bold transition-all ${
                                    isSelected
                                      ? "border-qc-red/30 bg-red-50 text-qc-red"
                                      : "border-border/80 bg-[#FAFBFD] text-slate-600 hover:border-qc-red/15 hover:bg-red-50/40"
                                  }`}
                                >
                                  <span>{option.label}</span>
                                  {count !== undefined && (
                                    <span className={`font-extrabold ${count > 0 ? "text-qc-red" : "text-muted-foreground"}`}>{count}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* 6. Custom dates */}
                        {datePreset === "custom" && (
                          <div className="grid grid-cols-2 gap-2 border-t border-[#EAEFF8] pt-3.5">
                            <label className="space-y-1.5">
                              <span className="text-xs font-bold text-muted-foreground">
                                Start
                              </span>

                              <input
                                type="date"
                                value={startDate}
                                onChange={(event) =>
                                  setStartDate(event.target.value)
                                }
                                className="h-9 w-full rounded-xl border border-[#DDE3F2] bg-[#FAFBFD] px-2.5 text-[13px] font-semibold text-qc-navy outline-none transition-all focus:border-qc-blue/25 focus:bg-white"
                              />
                            </label>

                            <label className="space-y-1.5">
                              <span className="text-xs font-bold text-muted-foreground">
                                End
                              </span>

                              <input
                                type="date"
                                value={endDate}
                                onChange={(event) =>
                                  setEndDate(event.target.value)
                                }
                                className="h-9 w-full rounded-xl border border-[#DDE3F2] bg-[#FAFBFD] px-2.5 text-[13px] font-semibold text-qc-navy outline-none transition-all focus:border-qc-blue/25 focus:bg-white"
                              />
                            </label>

                            <button
                              type="button"
                              onClick={loadExaminations}
                              className="col-span-2 h-9 rounded-xl bg-qc-yellow text-xs font-extrabold text-qc-navy transition-all hover:-translate-y-0.5 hover:bg-[#eac13d]"
                            >
                              Apply custom range
                            </button>
                          </div>
                        )}

                        {/* Reset */}
                        {hasActiveFilters && (
                          <button
                            type="button"
                            onClick={handleResetFilters}
                            className="flex w-full items-center justify-center rounded-xl border border-[#DDE3F2] bg-[#FAFBFD] px-3 py-2.5 text-xs font-extrabold text-muted-foreground transition-all hover:bg-qc-blue/[0.04] hover:text-qc-blue"
                          >
                            Reset all filters
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Import / Export */}
                <div className="flex shrink-0 items-center gap-2">
                  {canManageExams && <ImportExamsButton />}
                  <ExportCsvButton />
                </div>
              </div>
            </div>

            {/* Active filter chips */}
            {hasActiveFilters && (
              <div className="flex flex-wrap items-center gap-2 border-t border-[#E7EAF1] pt-3">
                <span className="text-xs font-extrabold uppercase tracking-[0.13em] text-muted-foreground">
                  Active
                </span>

                {isSlaFiltered && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-red-100 bg-red-50 px-2.5 py-1 text-xs font-bold text-qc-red">
                    <span>
                      {SLA_STATUS_OPTIONS.find((option) => option.key === slaStatus)?.label}
                    </span>

                    <button
                      type="button"
                      onClick={() => setSlaStatus("all")}
                      className="hover:text-qc-navy"
                      title="Clear SLA filter"
                      aria-label="Clear SLA filter"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                {isAgeFiltered && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-qc-orange/20 bg-orange-50 px-2.5 py-1 text-xs font-bold text-qc-orange">
                    <span>
                      Waiting {BACKLOG_AGE_GROUPS.find((group) => group.key === backlogAge)?.label.toLowerCase()}
                    </span>

                    <button
                      type="button"
                      onClick={() => setBacklogAge("all")}
                      className="hover:text-qc-navy"
                      title="Clear waiting-time filter"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                {isDateFiltered && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-qc-blue/15 bg-qc-blue/5 px-2.5 py-1 text-xs font-bold text-qc-blue">
                    <span>
                      {
                        datePresets.find(
                          (preset) => preset.id === datePreset,
                        )?.label
                      }
                    </span>

                    <button
                      type="button"
                      onClick={() => setDatePreset("all")}
                      className="hover:text-qc-navy"
                      title="Clear date filter"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                {isModalityFiltered && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#DDE3F2] bg-white px-2.5 py-1 text-xs font-bold text-qc-navy">
                    <span>
                      Modalities:{" "}
                      {selectedModalities.length === 0
                        ? "None (0)"
                        : selectedModalities
                            .map(
                              (m) =>
                                MODALITY_CONFIG[
                                  m as ModalityCode
                                ]?.shortName || m,
                            )
                            .join(", ")}
                    </span>

                    <button
                      type="button"
                      onClick={() =>
                        setSelectedModalities(ALL_MODALITIES)
                      }
                      className="text-slate-500 hover:text-qc-navy"
                      title="Reset to all modalities"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                {isCategoryFiltered && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#DDE3F2] bg-white px-2.5 py-1 text-xs font-bold text-qc-navy">
                    <span>
                      Patient:{" "}
                      {selectedCategories.length === 0
                        ? "None (0)"
                        : selectedCategories.join(", ")}
                    </span>

                    <button
                      type="button"
                      onClick={() =>
                        setSelectedCategories(ALL_CATEGORIES)
                      }
                      className="text-slate-500 hover:text-qc-navy"
                      title="Reset to all patient categories"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                {isSearchFiltered && (
                  <span className="inline-flex max-w-[200px] items-center gap-1.5 truncate rounded-full border border-[#DDE3F2] bg-white px-2.5 py-1 text-xs font-bold text-qc-navy">
                    <span className="truncate">
                      “{searchTerm}”
                    </span>

                    <button
                      type="button"
                      onClick={() => setSearchTerm("")}
                      className="shrink-0 text-slate-500 hover:text-qc-navy"
                      title="Clear search"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="ml-auto text-xs font-extrabold text-muted-foreground transition-colors hover:text-qc-blue"
                >
                  Clear all
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* =====================================================
          SUMMARY CARDS
      ===================================================== */}

      <section
        aria-label="Examination summary"
        className="grid grid-cols-2 gap-3 xl:grid-cols-4"
      >
        {/* Matching */}
        <div className="group relative overflow-hidden rounded-[24px] border border-[#DDE3F2] bg-white px-4 py-4 shadow-[0_3px_14px_rgba(0,53,122,0.04)] transition-all duration-300 hover:-translate-y-0.5 hover:shadow-[0_10px_24px_rgba(0,53,122,0.08)]">
          <div className="pointer-events-none absolute -right-7 -top-7 h-20 w-20 rounded-full bg-qc-blue/[0.045] blur-xl transition-transform duration-500 group-hover:scale-125" />

          <div className="relative">
            <p className="text-xs font-extrabold uppercase tracking-[0.11em] text-muted-foreground">
              Matching
            </p>

            <div className="mt-3 flex items-baseline gap-1.5">
              <span className="text-2xl font-extrabold tracking-tight text-qc-navy">
                {matchingCount}
              </span>

              <span className="text-[13px] font-semibold text-muted-foreground">
                studies
              </span>
            </div>
          </div>
        </div>

        {/* Finalized */}
        <div className="group relative overflow-hidden rounded-[24px] border border-[#DDE3F2] bg-white px-4 py-4 shadow-[0_3px_14px_rgba(0,53,122,0.04)] transition-all duration-300 hover:-translate-y-0.5 hover:shadow-[0_10px_24px_rgba(0,53,122,0.08)]">
          <div className="pointer-events-none absolute -right-7 -top-7 h-20 w-20 rounded-full bg-qc-blue/[0.05] blur-xl transition-transform duration-500 group-hover:scale-125" />

          <div className="relative">
            <p className="text-xs font-extrabold uppercase tracking-[0.11em] text-muted-foreground">
              Finalized
            </p>

            <div className="mt-3 flex items-baseline gap-1.5">
              <span className="text-2xl font-extrabold tracking-tight text-qc-blue">
                {summary.totalFinalized}
              </span>

              <span className="text-[13px] font-semibold text-muted-foreground">
                signed
              </span>
            </div>
          </div>
        </div>

        {/* Backlog */}
        <div
          className={`group relative overflow-hidden rounded-[24px] border px-4 py-4 shadow-[0_3px_14px_rgba(0,53,122,0.04)] transition-all duration-300 hover:-translate-y-0.5 ${
            summary.totalBacklog > 0
              ? "border-orange-100 bg-[linear-gradient(145deg,#FFFDFC_0%,#FFF8F2_100%)] hover:border-orange-200 hover:shadow-[0_10px_24px_rgba(234,88,12,0.08)]"
              : "border-[#DDE3F2] bg-white hover:shadow-[0_10px_24px_rgba(0,53,122,0.08)]"
          }`}
        >
          <div
            className={`pointer-events-none absolute -right-7 -top-7 h-20 w-20 rounded-full blur-xl transition-transform duration-500 group-hover:scale-125 ${
              summary.totalBacklog > 0
                ? "bg-qc-orange/[0.09]"
                : "bg-qc-blue/[0.05]"
            }`}
          />

          <div className="relative">
            <p className="text-xs font-extrabold uppercase tracking-[0.11em] text-muted-foreground">
              Backlog
            </p>

            <div className="mt-3 flex items-baseline gap-1.5">
              <span
                className={`text-2xl font-extrabold tracking-tight ${
                  summary.totalBacklog > 0
                    ? "text-qc-orange"
                    : "text-qc-blue"
                }`}
              >
                {summary.totalBacklog}
              </span>

              <span className="text-[13px] font-semibold text-muted-foreground">
                pending
              </span>
            </div>

          </div>
        </div>

        {/* Average Turnaround Time */}
        <div className="group relative overflow-hidden rounded-[24px] border border-[#DDE3F2] bg-white px-4 py-4 shadow-[0_3px_14px_rgba(0,53,122,0.04)] transition-all duration-300 hover:-translate-y-0.5 hover:shadow-[0_10px_24px_rgba(0,53,122,0.08)]">
          <div className="pointer-events-none absolute -right-7 -top-7 h-20 w-20 rounded-full bg-qc-yellow/[0.07] blur-xl transition-transform duration-500 group-hover:scale-125" />

          <div className="relative">
            <p className="text-xs font-extrabold uppercase tracking-[0.11em] text-muted-foreground">
              Average Turnaround Time
            </p>

            <div className="mt-3 flex items-baseline gap-1.5">
              <span className="text-2xl font-extrabold tracking-tight text-qc-navy">
                {summary.avgTatMinutes > 0
                  ? `${summary.avgTatHours} hrs`
                  : "—"}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* =====================================================
          RESULTS
      ===================================================== */}

      <section
        ref={resultsRef}
        className={`scroll-mt-4 overflow-hidden rounded-[28px] border border-[#DDE3F2] bg-white shadow-[0_4px_18px_rgba(0,53,122,0.05)] transition-opacity duration-200 ${
          isPending ? "opacity-60" : "opacity-100"
        }`}
      >
        {/* ===================================================
            RESULTS HEADER
        =================================================== */}

        <div className="relative overflow-hidden border-b border-[#E4E8F1] bg-[linear-gradient(110deg,#F9FAFE_0%,#F4F7FF_55%,#FFF9E9_100%)] px-5 py-4 sm:px-6">
          <div className="pointer-events-none absolute -right-8 -top-12 h-32 w-32 rounded-full bg-qc-yellow/10" />

          <div className="pointer-events-none absolute bottom-0 right-28 h-16 w-16 rounded-full bg-qc-blue/[0.035]" />

          <div className="relative flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-lg font-extrabold tracking-tight text-qc-navy">
                {statusTab === "backlog"
                  ? "ACTIVE READING QUEUE"
                  : statusTab === "finalized"
                    ? "Finalized archive"
                    : "All examination records"}
              </h2>
            </div>

            {isPending && (
              <span className="inline-flex w-fit items-center rounded-full border border-qc-blue/10 bg-white/70 px-3 py-1.5 text-xs font-extrabold text-qc-blue">
                Updating…
              </span>
            )}

            {slaAlerts.length > 0 && (
              <span
                aria-busy={isPending}
                className={`inline-flex w-fit flex-wrap items-center gap-1 rounded-full border border-red-100 bg-red-50 px-3 py-1.5 text-xs font-extrabold text-qc-red transition-opacity ${
                  isPending ? "opacity-60" : "opacity-100"
                }`}
              >
                {renderSlaAlertButtons()}
              </span>
            )}
          </div>
        </div>

        {/* ===================================================
            TABLE
        =================================================== */}

        {/* Phones and tablets: one card per exam */}
        <ExamCardList
          className="lg:hidden"
          items={items}
          statusTab={statusTab}
          onSigned={() => {
            loadExaminations();
            notifyDatabaseChanged();
          }}
          onResetFilters={handleResetFilters}
          canManageExams={canManageExams}
        />

        {/* Desktop: full table */}
        <div className="hidden overflow-x-auto lg:block">
          <table className="w-full min-w-[1060px] text-left">
            <thead className="border-b border-[#E8EBF2] bg-[#FBFCFE]">
              <tr className="text-xs font-extrabold uppercase tracking-[0.11em] text-muted-foreground">
                <th className="px-5 py-3.5">
                  Accession
                </th>

                <th className="px-5 py-3.5">
                  Modality
                </th>

                <th className="px-5 py-3.5">
                  Patient Category
                </th>

                <th className="px-5 py-3.5">
                  Study date
                </th>

                {statusTab === "backlog" && (
                  <>
                    <th className="px-5 py-3.5">
                      Dwell
                    </th>

                    <th className="px-5 py-3.5">
                      SLA
                    </th>

                    <th className="px-5 py-3.5 text-right">
                      Action
                    </th>
                  </>
                )}

                {statusTab === "finalized" && (
                  <>
                    <th className="px-5 py-3.5">
                      Completed
                    </th>

                    <th className="px-5 py-3.5">
                      Signed date
                    </th>

                    <th className="px-5 py-3.5 text-right">
                      TAT
                    </th>

                    <th className="px-5 py-3.5 text-center">
                      SLA
                    </th>
                  </>
                )}

                {statusTab === "all" && (
                  <>
                    <th className="px-5 py-3.5">
                      Status
                    </th>

                    <th className="px-5 py-3.5">
                      Signed date
                    </th>

                    <th className="px-5 py-3.5 text-right">
                      TAT / dwell
                    </th>

                    <th className="px-5 py-3.5 text-right">
                      Action
                    </th>
                  </>
                )}
              </tr>
            </thead>

            <tbody className="divide-y divide-[#EDF0F5]">
              {items.map((item) => (
                <tr
                  key={item.examId}
                  className={`group transition-colors ${
                    item.isBreached
                      ? "bg-red-50/[0.28] hover:bg-red-50/[0.5]"
                      : "hover:bg-qc-blue/[0.025]"
                  }`}
                >
                  {/* Accession */}
                  <td className="px-5 py-4">
                    <div className="flex items-center gap-2">
                      <div
                        className={`h-1.5 w-1.5 rounded-full ${
                          item.isBreached
                            ? "bg-qc-red"
                            : item.isFinalized
                              ? "bg-qc-blue"
                              : "bg-qc-yellow"
                        }`}
                      />

                      <span className="font-mono text-xs font-extrabold tracking-tight text-qc-navy">
                        {item.identifier}
                      </span>

                      {item.isCarryOver && (
                        <span className="rounded-full border border-qc-blue/15 bg-qc-blue/5 px-2 py-0.5 text-xs font-extrabold text-qc-blue">
                          Carry-over
                        </span>
                      )}
                    </div>
                  </td>

                  {/* Modality */}
                  <td className="px-5 py-4">
                    <span className="inline-flex rounded-xl border border-[#E1E5EE] bg-[#FAFBFD] px-2.5 py-1 text-xs font-extrabold text-qc-navy transition-colors group-hover:border-qc-blue/10">
                      {MODALITY_CONFIG[
                        item.modalityCode as ModalityCode
                      ]?.shortName ?? item.modalityCode}
                    </span>
                  </td>

                  {/* Patient Category */}
                  <td className="px-5 py-4">
                    <span
                      className={`inline-flex rounded-xl border px-2.5 py-1 text-xs font-extrabold ${getTriageBadgeClass(
                        item.triageLevel,
                      )}`}
                    >
                      {item.triageLevel}
                    </span>
                  </td>

                  {/* Study date */}
                  <td className="px-5 py-4">
                    <span className="font-mono text-[13px] font-semibold text-muted-foreground">
                      {item.studyDateFormatted}
                    </span>
                  </td>

                  {/* =================================================
                      BACKLOG
                  ================================================= */}

                  {statusTab === "backlog" && (
                    <>
                      <td className="px-5 py-4">
                        <div className="flex flex-col">
                          <span
                            className={`font-mono text-xs font-extrabold ${
                              item.isBreached
                                ? "text-qc-red"
                                : "text-qc-orange"
                            }`}
                          >
                            {item.dwellHours !== null &&
                            item.dwellHours !== undefined
                              ? `${item.dwellHours} hrs`
                              : item.dwellMinutes !== null &&
                                  item.dwellMinutes !== undefined
                                ? `${Number(
                                    (item.dwellMinutes / 60).toFixed(1),
                                  )} hrs`
                                : "—"}
                          </span>

                          {item.isBreached && (
                            <span className="mt-0.5 text-xs font-extrabold text-qc-red">
                              Breached
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-5 py-4">
                        <span className="font-mono text-[13px] font-semibold text-muted-foreground">
                          {item.targetTatHours !== null &&
                          item.targetTatHours !== undefined
                            ? `${item.targetTatHours} hrs`
                            : item.targetTatMinutes
                              ? `${Math.round(
                                  item.targetTatMinutes / 60,
                                )} hrs`
                              : "—"}
                        </span>
                      </td>

                      <td className="px-5 py-4">
                        <div className="flex items-center justify-end gap-1.5">
                          {canManageExams && (
                            <>
                              <EditExamDialog item={item} />

                              <DeleteExamDialog
                                examId={item.examId}
                                identifier={item.identifier}
                              />
                            </>
                          )}

                          <form
                            action={async (formData) => {
                              const result = await signOffReportAction(formData);
                              if (!result.success) window.alert(result.error ?? "The report could not be signed off.");

                              loadExaminations();
                              notifyDatabaseChanged();
                            }}
                            className="inline"
                          >
                            <input
                              type="hidden"
                              name="examId"
                              value={item.examId}
                            />

                            <button
                              type="submit"
                              className="inline-flex items-center gap-1.5 rounded-xl bg-qc-yellow px-3 py-2 text-xs font-extrabold text-qc-navy shadow-[0_3px_8px_rgba(242,203,73,0.12)] transition-all hover:-translate-y-0.5 hover:bg-[#eac13d] hover:shadow-[0_5px_12px_rgba(242,203,73,0.18)] active:translate-y-0"
                            >
                              Sign Off
                            </button>
                          </form>
                        </div>
                      </td>
                    </>
                  )}

                  {/* =================================================
                      FINALIZED
                  ================================================= */}

                  {statusTab === "finalized" && (
                    <>
                      <td className="px-5 py-4">
                        <span className="font-mono text-[13px] font-semibold text-muted-foreground">
                          {item.examCompletedAtFormatted || "—"}
                        </span>
                      </td>

                      <td className="px-5 py-4">
                        <span className="font-mono text-[13px] font-semibold text-muted-foreground">
                          {item.reportSignedAtFormatted || "—"}
                        </span>
                      </td>

                      <td className="px-5 py-4 text-right">
                        <span className="font-mono text-xs font-extrabold text-qc-blue">
                          {item.tatHours !== null &&
                          item.tatHours !== undefined
                            ? `${item.tatHours} hrs`
                            : item.tatMinutes
                              ? `${Number(
                                  (item.tatMinutes / 60).toFixed(1),
                                )} hrs`
                              : "—"}
                        </span>
                      </td>

                      <td className="px-5 py-4 text-center">
                        {item.isBreached ? (
                          <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-extrabold text-qc-red">
                            Breached
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full border border-qc-blue/15 bg-qc-blue/5 px-2.5 py-1 text-xs font-extrabold text-qc-blue">
                            Met SLA
                          </span>
                        )}
                      </td>
                    </>
                  )}

                  {/* =================================================
                      ALL
                  ================================================= */}

                  {statusTab === "all" && (
                    <>
                      <td className="px-5 py-4">
                        <span
                          className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-extrabold ${getStatusBadgeClass(
                            item.isFinalized,
                          )}`}
                        >
                          {item.isFinalized
                            ? "Finalized"
                            : "Pending"}
                        </span>
                      </td>

                      <td className="px-5 py-4">
                        <span className="font-mono text-[13px] font-semibold text-muted-foreground">
                          {item.reportSignedAtFormatted || "—"}
                        </span>
                      </td>

                      <td className="px-5 py-4 text-right">
                        {item.isFinalized ? (
                          <span className="font-mono text-xs font-extrabold text-qc-blue">
                            {item.tatHours !== null &&
                            item.tatHours !== undefined
                              ? `${item.tatHours} hrs`
                              : item.tatMinutes
                                ? `${Number(
                                    (item.tatMinutes / 60).toFixed(1),
                                  )} hrs`
                                : "—"}
                          </span>
                        ) : (
                          <span className="font-mono text-xs font-extrabold text-qc-orange">
                            {item.dwellHours !== null &&
                            item.dwellHours !== undefined
                              ? `${item.dwellHours} hrs`
                              : item.dwellMinutes !== null &&
                                  item.dwellMinutes !== undefined
                                ? `${Number(
                                    (item.dwellMinutes / 60).toFixed(1),
                                  )} hrs`
                                : "—"}
                          </span>
                        )}
                      </td>

                      <td className="px-5 py-4 text-right">
                        {!item.isFinalized && (
                          <form
                            action={async (formData) => {
                              const result = await signOffReportAction(formData);
                              if (!result.success) window.alert(result.error ?? "The report could not be signed off.");

                              loadExaminations();
                              notifyDatabaseChanged();
                            }}
                            className="inline"
                          >
                            <input
                              type="hidden"
                              name="examId"
                              value={item.examId}
                            />

                            <button
                              type="submit"
                              className="inline-flex items-center gap-1.5 rounded-xl bg-qc-yellow px-3 py-2 text-xs font-extrabold text-qc-navy shadow-[0_3px_8px_rgba(242,203,73,0.12)] transition-all hover:-translate-y-0.5 hover:bg-[#eac13d] hover:shadow-[0_5px_12px_rgba(242,203,73,0.18)] active:translate-y-0"
                            >
                              Sign Off
                            </button>
                          </form>
                        )}
                      </td>
                    </>
                  )}
                </tr>
              ))}

              {/* ===================================================
                  EMPTY STATE
              =================================================== */}

              {items.length === 0 && (
                <tr>
                  <td
                    colSpan={8}
                    className="px-5 py-16 text-center"
                  >
                    <div className="mx-auto flex max-w-sm flex-col items-center">
                      <h3 className="text-sm font-extrabold text-qc-navy">
                        No records found
                      </h3>

                      <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted-foreground">
                        Adjust the current filters or search term
                        to view more examinations.
                      </p>

                      <button
                        type="button"
                        onClick={handleResetFilters}
                        className="mt-4 inline-flex items-center rounded-xl border border-[#DDE3F2] bg-white px-3 py-2 text-xs font-extrabold text-qc-blue shadow-sm transition-all hover:-translate-y-0.5 hover:bg-qc-blue/[0.04]"
                      >
                        Reset filters
                      </button>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* ===================================================
            FOOTER
        =================================================== */}

        <div className="flex flex-col gap-2 border-t border-[#E8EBF2] bg-[#FBFCFE] px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs font-semibold text-muted-foreground">
            {matchingCount === 0
              ? "0 records"
              : `${firstShown}–${lastShown} of ${matchingCount} ${matchingCount === 1 ? "record" : "records"}`}
          </span>

          <div className="flex flex-wrap items-center gap-4">
            {pageCount > 1 && (
              <nav
                aria-label="Examination pages"
                className="flex items-center gap-2"
              >
                <button
                  type="button"
                  onClick={() => goToPage(page - 1)}
                  disabled={page <= 1}
                  aria-label="Previous page"
                  className={pagerButtonClass}
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>

                <span
                  aria-live="polite"
                  className="min-w-[92px] text-center text-xs font-extrabold text-qc-navy"
                >
                  Page {page} of {pageCount}
                </span>

                <button
                  type="button"
                  onClick={() => goToPage(page + 1)}
                  disabled={page >= pageCount}
                  aria-label="Next page"
                  className={pagerButtonClass}
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </nav>
            )}

            {slaAlerts.length > 0 && (
              <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-qc-red">
                <span className="h-1.5 w-1.5 rounded-full bg-qc-red" />
                {renderSlaAlertButtons()}
              </span>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}