"use server";

import { requireAdmin, requireUser } from "@/lib/auth/dal";
import prisma from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { revalidatePath } from "next/cache";
import {
  TriageLevel,
  UrgencyLevel,
  ModalityCode,
  ExaminationStatusCode,
  ReportStatusCode,
} from "@/lib/enums";
import {
  actorOf,
  diffFields,
  isTestModeActive,
  recordExamChanges,
  AUDITED_EXAM_FIELDS,
  AUDITED_REPORT_FIELDS,
} from "@/lib/audit";
import type { CurrentUser } from "@/lib/auth/roles";
import { csvLine } from "@/lib/csv";
import { BACKLOG_AGE_GROUPS, backlogAgeGroup, emptyBacklogAges, isBacklogAgeKey, type BacklogAgeCounts, type BacklogAgeKey } from "@/lib/backlog-age";

/** Result of an action the screen reports back to the user. */
export interface ExamActionResult {
  success: boolean;
  error?: string;
}

const SIGNED_OFF_LOCKED =
  "This exam is already signed off. A signed-off exam cannot be signed again, cancelled or deleted; amendments go through a re-upload within the amendment window.";

/** Refuses a change to a signed-off exam and records the attempt (outside the refused transaction). */
async function refuseSignedOff(
  user: CurrentUser,
  exam: { examId: string; examinationIdentifier: string },
  attempted: "SIGN_OFF" | "CANCEL" | "DELETE",
): Promise<ExamActionResult> {
  try {
    await prisma.$transaction(async (tx) => {
      await recordExamChanges(
        tx,
        [{ examId: exam.examId, accession: exam.examinationIdentifier, action: "REFUSED_SIGNED_OFF", changes: { attempted: [null, attempted], reason: [null, "Already signed off."] } }],
        { actor: actorOf(user), source: "MANUAL", testMode: await isTestModeActive(tx) },
      );
    });
  } catch (logError) {
    console.error("Could not log the refused change:", logError);
  }
  return { success: false, error: SIGNED_OFF_LOCKED };
}

const isDuplicateKey = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

// ============================================================================
// 1. ACTION: Log New Examination (Manual Ingestion)
// ============================================================================
export async function createExaminationAction(formData: FormData) {
  const user = await requireAdmin();
  const examinationIdentifier = formData.get("examinationIdentifier") as string;
  const modalityCode = (formData.get("modalityCode") as string) || ModalityCode.CT;
  const triageLevel = (formData.get("triageLevel") as string) || TriageLevel.OPD;
  const statusCode =
    (formData.get("statusCode") as string) || ExaminationStatusCode.EXAM_COMPLETED;

  const now = new Date();

  await prisma.$transaction(async (tx) => {
    const exam = await tx.examination.create({
      data: {
        examinationIdentifier,
        modalityCode,
        statusCode,
        triageLevel,
        studyDate: now,
        examCompletedAt: now,
      },
    });
    await recordExamChanges(
      tx,
      [{ examId: exam.examId, accession: exam.examinationIdentifier, action: "CREATE", changes: diffFields(null, exam, AUDITED_EXAM_FIELDS) }],
      { actor: actorOf(user), source: "MANUAL", testMode: await isTestModeActive(tx) },
    );
  });

  revalidatePath("/");
}

// ============================================================================
// 2. ACTION: Sign Off Report (TAT & SLA Engine)
// ============================================================================
export async function signOffReportAction(formData: FormData): Promise<ExamActionResult> {
  const user = await requireUser();
  const examId = formData.get("examId") as string;
  const now = new Date();

  const exam = await prisma.examination.findUnique({
    where: { examId },
    include: { modality: { include: { slaConfigs: true } }, report: true },
  });

  if (!exam || !exam.examCompletedAt) {
    return { success: false, error: "Exam not found or its completion time is missing." };
  }
  if (exam.report?.reportSignedAt) return refuseSignedOff(user, exam, "SIGN_OFF");

  // Turnaround Time in minutes: (ReportSigned - ExamCompleted)
  const diffMs = now.getTime() - new Date(exam.examCompletedAt).getTime();
  const tatMinutes = Number((diffMs / (1000 * 60)).toFixed(2));

  // Match SLA Target Rule
  const targetRule = exam.modality.slaConfigs.find(
    (s) => s.triageLevel === exam.triageLevel,
  );
  const isSlaBreached = targetRule
    ? tatMinutes > targetRule.targetTatMinutes
    : false;

  const signed = {
    reportSignedAt: now,
    tatExamToSignMinutes: tatMinutes,
    isSlaBreached,
    reportStatus: ReportStatusCode.FINALIZED,
  };
  try {
    await prisma.$transaction(async (tx) => {
      // Only an unsigned report may be signed. If two people sign at the same moment,
      // the second create hits the unique exam_id and is refused (caught below).
      const updatedUnsigned = await tx.radiologyReport.updateMany({ where: { examId, reportSignedAt: null }, data: signed });
      const report = updatedUnsigned.count > 0
        ? await tx.radiologyReport.findUniqueOrThrow({ where: { examId } })
        : await tx.radiologyReport.create({ data: { examId, ...signed } });
      const updated = await tx.examination.update({
        where: { examId },
        data: { statusCode: ExaminationStatusCode.COMPLETED_SIGNED_OFF },
      });
      await recordExamChanges(
        tx,
        [{
          examId,
          accession: exam.examinationIdentifier,
          action: "SIGN_OFF",
          changes: {
            ...diffFields(exam, updated, ["statusCode"]),
            ...diffFields(exam.report, report, AUDITED_REPORT_FIELDS),
          },
        }],
        { actor: actorOf(user), source: "MANUAL", testMode: await isTestModeActive(tx) },
      );
    });
  } catch (error) {
    if (isDuplicateKey(error)) return refuseSignedOff(user, exam, "SIGN_OFF");
    throw error;
  }

  revalidatePath("/");
  return { success: true };
}

// ============================================================================
// 6. ACTION: Client Request - Export Raw De-Identified Data to CSV
// Used by hospital staff to audit timestamps against RIS and monthly reports
// ============================================================================
export async function exportExaminationsCSVAction(): Promise<string> {
  await requireUser();
  const exams = await prisma.examination.findMany({
    include: {
      report: { include: { radiologist: { select: { fullName: true } } } },
      modality: { include: { slaConfigs: true } },
    },
    orderBy: { studyDate: "desc" },
  });
  const headers = [
    "Accession_Number",
    "Modality_Code",
    "Triage_Origin",
    "Clinical_Urgency",
    "Study_Date",
    "Exam_Completed_T1",
    "Report_Signed_T2",
    "Turnaround_Time_Minutes",
    "Turnaround_Time_Hours",
    "Target_SLA_Minutes",
    "SLA_Breach_Status",
    "Workflow_Status",
    "Radiologist",
  ];
  const rows = exams.map((e) => {
    const targetRule = e.modality.slaConfigs.find(
      (s) => s.triageLevel === e.triageLevel
    );
    const tatMinutes = e.report?.tatExamToSignMinutes ?? "";
    const tatHours = tatMinutes !== "" ? (Number(tatMinutes) / 60).toFixed(2) : "";
    const isBreached = e.report ? (e.report.isSlaBreached ? "BREACHED" : "MET_SLA") : "PENDING";
    return csvLine([
      e.examinationIdentifier,
      e.modalityCode,
      e.triageLevel,
      e.triageLevel === "ER" ? "STAT" : "ROUTINE",
      e.studyDate.toISOString().split("T")[0],
      e.examCompletedAt ? e.examCompletedAt.toISOString() : "",
      e.report?.reportSignedAt ? e.report.reportSignedAt.toISOString() : "",
      tatMinutes,
      tatHours,
      targetRule?.targetTatMinutes ?? "",
      isBreached,
      e.statusCode,
      e.report?.radiologist?.fullName ?? "",
    ]);
  });
  return [csvLine(headers), ...rows].join("\n");
}

// ============================================================================
// 9. AGENDA 4 ACTIONS: Examination Record Lifecycle Management
// ============================================================================

/**
 * 9A. ACTION: Update Unfinalized Examination Details
 * Corrects manual entry mistakes (Accession ID, Modality, Triage, Urgency, Notes)
 */
export async function updateExaminationAction(formData: FormData) {
  const user = await requireAdmin();
  const examId = formData.get("examId") as string;
  const examinationIdentifier = (formData.get("examinationIdentifier") as string)?.trim();
  const modalityCode = formData.get("modalityCode") as string;
  const triageLevel = formData.get("triageLevel") as string;
  const notes = (formData.get("notes") as string)?.trim() || null;

  if (!examId || !examinationIdentifier || !modalityCode || !triageLevel) {
    throw new Error("Missing required examination update fields.");
  }

  // Safety check: Prevent modifying core parameters if already finalized
  const existing = await prisma.examination.findUnique({
    where: { examId },
    include: { report: true },
  });

  if (!existing) {
    throw new Error("Examination not found.");
  }

  if (existing.report?.reportSignedAt) {
    throw new Error("Finalized examination parameters cannot be modified to preserve audit integrity.");
  }

  await prisma.$transaction(async (tx) => {
    const updated = await tx.examination.update({
      where: { examId },
      data: {
        examinationIdentifier,
        modalityCode,
        triageLevel,
        notes,
      },
    });
    const changes = diffFields(existing, updated, AUDITED_EXAM_FIELDS);
    if (Object.keys(changes).length > 0) {
      await recordExamChanges(
        tx,
        [{ examId, accession: updated.examinationIdentifier, action: "UPDATE", changes }],
        { actor: actorOf(user), source: "MANUAL", testMode: await isTestModeActive(tx) },
      );
    }
  });

  revalidatePath("/");
  revalidatePath("/patient");
}

/**
 * 9B. ACTION: Soft Cancel Examination (Clinical Standard for Aborted Procedures)
 * Sets status to CANCELLED, removing from queue & TAT while preserving medical-legal logs
 */
export async function cancelExaminationAction(formData: FormData): Promise<ExamActionResult> {
  const user = await requireAdmin();
  const examId = formData.get("examId") as string;
  if (!examId) return { success: false, error: "Missing exam for cancellation." };

  const current = await prisma.examination.findUnique({ where: { examId }, include: { report: true } });
  if (!current) return { success: false, error: "Examination not found." };
  if (current.report?.reportSignedAt) return refuseSignedOff(user, current, "CANCEL");

  await prisma.$transaction(async (tx) => {
    const before = await tx.examination.findUnique({ where: { examId } });
    if (!before) throw new Error("Examination not found.");
    const updated = await tx.examination.update({
      where: { examId },
      data: {
        statusCode: ExaminationStatusCode.CANCELLED,
      },
    });
    await recordExamChanges(
      tx,
      [{ examId, accession: updated.examinationIdentifier, action: "CANCEL", changes: diffFields(before, updated, ["statusCode"]) }],
      { actor: actorOf(user), source: "MANUAL", testMode: await isTestModeActive(tx) },
    );
  });

  revalidatePath("/");
  revalidatePath("/patient");
  return { success: true };
}

/**
 * 9C. ACTION: Hard Delete Examination (Administrative Duplicate Cleanup)
 * Permanently removes mistaken double entries from database (cascades report)
 */
export async function deleteExaminationAction(formData: FormData): Promise<ExamActionResult> {
  const user = await requireAdmin();
  const examId = formData.get("examId") as string;
  if (!examId) return { success: false, error: "Missing exam for deletion." };

  const current = await prisma.examination.findUnique({ where: { examId }, include: { report: true } });
  if (!current) return { success: false, error: "Examination not found." };
  if (current.report?.reportSignedAt) return refuseSignedOff(user, current, "DELETE");

  await prisma.$transaction(async (tx) => {
    const before = await tx.examination.findUnique({ where: { examId }, include: { report: true } });
    if (!before) throw new Error("Examination not found.");
    await tx.examination.delete({
      where: { examId },
    });
    // The removed values are kept in the log, since the row itself is gone.
    await recordExamChanges(
      tx,
      [{
        examId,
        accession: before.examinationIdentifier,
        action: "DELETE",
        changes: {
          ...diffFields(before, null, AUDITED_EXAM_FIELDS),
          ...diffFields(before.report, null, AUDITED_REPORT_FIELDS),
        },
      }],
      { actor: actorOf(user), source: "MANUAL", testMode: await isTestModeActive(tx) },
    );
  });

  revalidatePath("/");
  revalidatePath("/patient");
  return { success: true };
}

// ============================================================================
// 10. ACTION: Advanced Filtered Examinations Query (Examinations Hub)
// Supports filtering exact exams by Status, Date Presets, Custom Range, Modality, etc.
// ============================================================================
export type SlaStatusFilter = "all" | "breached" | "overdue";

export interface ExaminationFilterOptions {
  statusType?: "all" | "backlog" | "finalized";
  datePreset?: "all" | "today" | "week" | "month" | "year" | "custom";
  startDate?: string;
  endDate?: string;
  modalityCode?: string;
  modalityCodes?: string[];
  triageLevel?: string;
  triageLevels?: string[];
  patientCategories?: string[];
  urgencyLevel?: string;
  searchTerm?: string;
  /** CAL-18: only exams still waiting for a report, that have waited this long since completion. */
  backlogAge?: BacklogAgeKey | "all";
  /** Only exams that missed their SLA: signed late (breached) or still unsigned past the target (overdue). */
  slaStatus?: SlaStatusFilter;
  /** 1-based page of the visible rows. */
  page?: number;
  /** Rows per page (default 50, capped at 200). */
  pageSize?: number;
}

export interface FilteredExaminationItem {
  examId: string;
  identifier: string;
  modalityCode: string;
  triageLevel: string;
  urgencyLevel: string;
  studyDateFormatted: string;
  isoDate: string;
  examCompletedAtFormatted: string | null;
  reportSignedAtFormatted: string | null;
  dwellMinutes: number | null;
  dwellHours: number | null;
  tatMinutes: number | null;
  tatHours: number | null;
  targetTatMinutes: number | null;
  targetTatHours: number | null;
  isBreached: boolean;
  isCarryOver: boolean;
  isFinalized: boolean;
  statusCode: string;
  notes: string;
}

export interface FilteredExaminationsResult {
  /** One page of rows for the selected status tab and age group, newest study first. */
  items: FilteredExaminationItem[];
  /** Rows matching the status tab and age group across every page. */
  totalCount: number;
  /** The page returned (1-based) and its size. */
  page: number;
  pageSize: number;
  /**
   * Counts across ALL statuses for the same date/modality/category/search
   * filters, so the tab badges and KPI cards stay consistent whichever tab is
   * open: totalCount = totalFinalized + totalBacklog.
   */
  summary: {
    totalCount: number;
    totalFinalized: number;
    totalBacklog: number;
    avgTatMinutes: number;
    avgTatHours: number;
    /** Signed reports whose TAT exceeded the SLA target. */
    totalBreached: number;
    /** Unsigned exams already waiting longer than their SLA target. */
    totalOverdue: number;
    /** CAL-18: completed, unsigned exams by how long they have waited (as of now). */
    backlogAges: BacklogAgeCounts;
  };
}

/** Local "YYYY-MM-DD" (toISOString would shift Philippine mornings to the previous day). */
function toLocalIsoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const EXAM_LIST_PAGE_SIZE = 50;
const EXAM_LIST_MAX_PAGE_SIZE = 200;
const EXAM_LIST_MAX_PAGE = 100_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const SIGNED: Prisma.ExaminationWhereInput = {
  report: { is: { reportSignedAt: { not: null } } },
};
const UNSIGNED: Prisma.ExaminationWhereInput = {
  OR: [{ report: { is: null } }, { report: { is: { reportSignedAt: null } } }],
};

function resolveExamDateFilter(
  options: ExaminationFilterOptions,
  now: Date,
): { gte: Date; lte: Date } | undefined {
  const datePreset = options.datePreset || "all";

  if (datePreset === "today") {
    const s = new Date(now);
    s.setHours(0, 0, 0, 0);
    const e = new Date(now);
    e.setHours(23, 59, 59, 999);
    return { gte: s, lte: e };
  }
  if (datePreset === "week") {
    const d = new Date(now);
    const day = d.getDay();
    const diffToMon = d.getDate() - (day === 0 ? 6 : day - 1);
    const mon = new Date(d);
    mon.setDate(diffToMon);
    mon.setHours(0, 0, 0, 0);
    const sun = new Date(mon);
    sun.setDate(mon.getDate() + 6);
    sun.setHours(23, 59, 59, 999);
    return { gte: mon, lte: sun };
  }
  if (datePreset === "month") {
    return {
      gte: new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0),
      lte: new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999),
    };
  }
  if (datePreset === "year") {
    return {
      gte: new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0),
      lte: new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999),
    };
  }
  if (datePreset === "custom" && options.startDate && options.endDate) {
    const sParts = options.startDate.split("-").map(Number);
    const eParts = options.endDate.split("-").map(Number);
    return {
      gte: new Date(sParts[0], sParts[1] - 1, sParts[2], 0, 0, 0, 0),
      lte: new Date(eParts[0], eParts[1] - 1, eParts[2], 23, 59, 59, 999),
    };
  }
  return undefined;
}

/** Date, modality, patient category and search filters (every status, never cancelled). */
function buildExamListWhere(
  options: ExaminationFilterOptions,
  now: Date,
): Prisma.ExaminationWhereInput {
  const whereClause: Prisma.ExaminationWhereInput = {
    statusCode: { not: "CANCELLED" },
  };

  const dateFilter = resolveExamDateFilter(options, now);
  if (dateFilter) {
    whereClause.studyDate = dateFilter;
  }

  // Modality filter: supports multiple codes or "ALL"
  if (options.modalityCodes !== undefined) {
    if (options.modalityCodes.includes("ALL")) {
      // All modalities selected -> no filter restriction
    } else if (options.modalityCodes.length === 0) {
      whereClause.modalityCode = { in: [] };
    } else {
      const expandedCodes = [...options.modalityCodes];
      if (expandedCodes.includes("XRAY") && !expandedCodes.includes("XR")) {
        expandedCodes.push("XR");
      }
      whereClause.modalityCode = { in: expandedCodes };
    }
  } else if (options.modalityCode && options.modalityCode !== "ALL") {
    if (options.modalityCode === "XRAY") {
      whereClause.modalityCode = { in: ["XRAY", "XR"] };
    } else {
      whereClause.modalityCode = options.modalityCode;
    }
  }

  // Patient Category / Triage Level filter (OPD, ER, IN): supports multiple or "ALL"
  const catList = options.triageLevels ?? options.patientCategories;
  if (catList !== undefined) {
    if (catList.includes("ALL")) {
      // All patient categories selected -> no filter restriction
    } else if (catList.length === 0) {
      whereClause.triageLevel = { in: [] };
    } else {
      whereClause.triageLevel = { in: catList };
    }
  } else if (options.triageLevel && options.triageLevel !== "ALL") {
    whereClause.triageLevel = options.triageLevel;
  }

  if (options.searchTerm && options.searchTerm.trim() !== "") {
    whereClause.examinationIdentifier = { contains: options.searchTerm.trim() };
  }

  return whereClause;
}

/** Completion-time window for exams that have waited `key` long as of `now` (CAL-18 edges). */
function backlogAgeCompletedWindow(key: BacklogAgeKey, now: Date): Prisma.DateTimeNullableFilter {
  const index = BACKLOG_AGE_GROUPS.findIndex((group) => group.key === key);
  const minHours = index === 0 ? 0 : BACKLOG_AGE_GROUPS[index - 1].maxHours;
  const maxHours = BACKLOG_AGE_GROUPS[index].maxHours;
  const window: Prisma.DateTimeNullableFilter = { not: null };
  // A completion time in the future counts as "less than 1 day", so the first group has no upper edge.
  if (minHours > 0) window.lte = new Date(now.getTime() - minHours * HOUR_MS);
  if (Number.isFinite(maxHours)) window.gt = new Date(now.getTime() - maxHours * HOUR_MS);
  return window;
}

/** Rows for the status tab and age group, on top of the shared filters. */
const BREACHED: Prisma.ExaminationWhereInput = {
  report: { is: { reportSignedAt: { not: null }, isSlaBreached: true } },
};

// A row's waiting time is rounded to 0.1 minute before it is compared with the target,
// so an exam counts as overdue once it has waited the target plus 0.05 minute (3 s).
const OVERDUE_ROUNDING_MS = 3_000;

interface SlaTargetRow {
  modalityCode: string;
  triageLevel: string;
  targetTatMinutes: number;
}

/** Unsigned exams already waiting longer than their own modality and patient-category target. */
function overdueWhere(slaRows: SlaTargetRow[], now: Date): Prisma.ExaminationWhereInput {
  const pastTarget = slaRows
    .filter((row) => row.targetTatMinutes > 0)
    .map((row) => ({
      modalityCode: row.modalityCode,
      triageLevel: row.triageLevel,
      examCompletedAt: {
        lte: new Date(now.getTime() - row.targetTatMinutes * MINUTE_MS - OVERDUE_ROUNDING_MS),
      },
    }));
  // No targets configured: nothing can be overdue (an empty OR matches no rows).
  return { AND: [UNSIGNED, { OR: pastTarget }] };
}

function buildVisibleWhere(
  base: Prisma.ExaminationWhereInput,
  options: ExaminationFilterOptions,
  now: Date,
  slaRows: SlaTargetRow[],
): Prisma.ExaminationWhereInput {
  const and: Prisma.ExaminationWhereInput[] = [base];
  if (options.statusType === "backlog") and.push(UNSIGNED);
  if (options.statusType === "finalized") and.push(SIGNED);

  if (isBacklogAgeKey(options.backlogAge)) {
    and.push(UNSIGNED, {
      examCompletedAt: backlogAgeCompletedWindow(options.backlogAge, now),
    });
  }

  if (options.slaStatus === "breached") and.push(BREACHED);
  if (options.slaStatus === "overdue") and.push(overdueWhere(slaRows, now));
  return { AND: and };
}

type SlaTargets = Map<string, number>;

function slaKey(modalityCode: string, triageLevel: string): string {
  return modalityCode + "|" + triageLevel;
}

/** Counts across every status for the shared filters, computed in the database. */
async function summarizeExamList(
  base: Prisma.ExaminationWhereInput,
  targets: SlaTargets,
  now: Date,
): Promise<FilteredExaminationsResult["summary"]> {
  const [totalCount, totalFinalized, tatStats, totalBreached, waiting] = await Promise.all([
    prisma.examination.count({ where: base }),
    prisma.examination.count({ where: { AND: [base, SIGNED] } }),
    prisma.radiologyReport.aggregate({
      where: { reportSignedAt: { not: null }, tatExamToSignMinutes: { gt: 0 }, examination: base },
      _avg: { tatExamToSignMinutes: true },
    }),
    prisma.radiologyReport.count({
      where: { reportSignedAt: { not: null }, isSlaBreached: true, examination: base },
    }),
    // The reading backlog is small (exams waiting for a report), so it is aged here.
    prisma.examination.findMany({
      where: { AND: [base, UNSIGNED, { examCompletedAt: { not: null } }] },
      select: { examCompletedAt: true, modalityCode: true, triageLevel: true },
    }),
  ]);

  const backlogAges = emptyBacklogAges();
  let totalOverdue = 0;
  for (const exam of waiting) {
    const ageMinutes = (now.getTime() - exam.examCompletedAt!.getTime()) / MINUTE_MS;
    backlogAges[backlogAgeGroup(ageMinutes)]++;
    const target = targets.get(slaKey(exam.modalityCode, exam.triageLevel));
    if (target && Number(ageMinutes.toFixed(1)) > target) totalOverdue++;
  }

  const avgTatMinutes = Number((tatStats._avg.tatExamToSignMinutes ?? 0).toFixed(1));
  return {
    totalCount,
    totalFinalized,
    totalBacklog: totalCount - totalFinalized,
    avgTatMinutes,
    avgTatHours: Number((avgTatMinutes / 60).toFixed(1)),
    totalBreached,
    totalOverdue,
    backlogAges,
  };
}

const examListInclude = { report: true } satisfies Prisma.ExaminationInclude;
type ExamListRow = Prisma.ExaminationGetPayload<{ include: typeof examListInclude }>;

function formatDateTime(d: Date): string {
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function toExamListItem(
  e: ExamListRow,
  targets: SlaTargets,
  now: Date,
  todayStart: Date,
): FilteredExaminationItem {
  const isFinalized = Boolean(e.report && e.report.reportSignedAt);
  const targetTat = targets.get(slaKey(e.modalityCode, e.triageLevel)) ?? null;

  let dwellMinutes: number | null = null;
  let dwellHours: number | null = null;
  let tatMinutes: number | null = null;
  let tatHours: number | null = null;
  let isBreached = false;
  let isCarryOver = false;

  if (isFinalized) {
    tatMinutes = e.report?.tatExamToSignMinutes ?? null;
    if (tatMinutes && tatMinutes > 0) {
      tatHours = Number((tatMinutes / 60).toFixed(1));
    }
    isBreached = Boolean(e.report?.isSlaBreached);
  } else {
    isCarryOver = new Date(e.studyDate) < todayStart;
    if (e.examCompletedAt) {
      dwellMinutes = Number(
        ((now.getTime() - new Date(e.examCompletedAt).getTime()) / MINUTE_MS).toFixed(1)
      );
      dwellHours = Number((dwellMinutes / 60).toFixed(1));
      isBreached = Boolean(targetTat && dwellMinutes > targetTat);
    }
  }

  return {
    examId: e.examId,
    identifier: e.examinationIdentifier,
    modalityCode: e.modalityCode,
    triageLevel: e.triageLevel,
    urgencyLevel: e.triageLevel === "ER" ? "STAT" : "ROUTINE",
    studyDateFormatted: new Date(e.studyDate).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }),
    isoDate: toLocalIsoDate(new Date(e.studyDate)),
    examCompletedAtFormatted: e.examCompletedAt ? formatDateTime(new Date(e.examCompletedAt)) : null,
    reportSignedAtFormatted: e.report?.reportSignedAt
      ? formatDateTime(new Date(e.report.reportSignedAt))
      : null,
    dwellMinutes,
    dwellHours,
    tatMinutes,
    tatHours,
    targetTatMinutes: targetTat,
    targetTatHours: targetTat !== null ? Number((targetTat / 60).toFixed(2)) : null,
    isBreached,
    isCarryOver,
    isFinalized,
    statusCode: e.statusCode,
    notes: e.notes ?? "",
  };
}

function clampPaging(options: ExaminationFilterOptions): { page: number; pageSize: number } {
  const pageSize = Math.min(
    EXAM_LIST_MAX_PAGE_SIZE,
    Math.max(1, Math.floor(Number(options.pageSize) || EXAM_LIST_PAGE_SIZE)),
  );
  const requested = Math.floor(Number(options.page) || 1);
  const page = Number.isSafeInteger(requested)
    ? Math.min(EXAM_LIST_MAX_PAGE, Math.max(1, requested))
    : 1;
  return { page, pageSize };
}

export async function fetchFilteredExaminationsAction(
  options: ExaminationFilterOptions
): Promise<FilteredExaminationsResult> {
  await requireUser();
  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const { page, pageSize } = clampPaging(options);

  const slaConfigs: SlaTargetRow[] = await prisma.slaConfiguration.findMany({
    select: { modalityCode: true, triageLevel: true, targetTatMinutes: true },
  });

  const base = buildExamListWhere(options, now);
  const visibleWhere = buildVisibleWhere(base, options, now, slaConfigs);
  const targets: SlaTargets = new Map(
    slaConfigs.map((s) => [slaKey(s.modalityCode, s.triageLevel), s.targetTatMinutes]),
  );

  // The summary ignores the status tab, age group and SLA filter, so every option keeps showing its count.
  const [summary, totalCount, rows] = await Promise.all([
    summarizeExamList(base, targets, now),
    prisma.examination.count({ where: visibleWhere }),
    prisma.examination.findMany({
      where: visibleWhere,
      include: examListInclude,
      orderBy: [{ studyDate: "desc" }, { examId: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return {
    items: rows.map((e) => toExamListItem(e, targets, now, todayStart)),
    totalCount,
    page,
    pageSize,
    summary,
  };
}
