import type { MatrixGroup, ProjectMatrix, ResultSummaryTable, ResultValue } from "../../api/client";

function trimZeros(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** Six significant digits, trailing zeros dropped; strings pass through. */
export function formatResultValue(value: ResultValue | undefined): string {
  if (value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (Number.isInteger(value) && Math.abs(value) < 1e6) {
    return String(value);
  }
  const text = value.toPrecision(6);
  if (text.includes("e")) {
    const [mantissa, exponent] = text.split("e");
    return `${trimZeros(mantissa)}e${exponent}`;
  }
  return trimZeros(text);
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Download a CSV string as a file named `filename`. */
export function downloadCsv(csv: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export const MATRIX_GROUP_TITLES: Record<MatrixGroup, string> = {
  fab: "Fab parameters",
  wafer_measurement: "Wafer measurements",
  device_measurement: "Device measurements",
  analysis: "Analyses",
};

/** Header: record,accession,type,wafer, then "group: label" (a key can
 * appear in several groups). Values unformatted. */
export function matrixToCsv(matrix: ProjectMatrix): string {
  const header = [
    "record",
    "accession",
    "type",
    "wafer",
    ...matrix.columns.map((column) => `${MATRIX_GROUP_TITLES[column.group]}: ${column.label}`),
  ];
  const lines = matrix.rows.map((row) =>
    [
      row.name,
      row.accession,
      row.entity_type,
      row.wafer?.accession ?? "",
      ...matrix.columns.map((column) => row.values[column.key]?.value ?? ""),
    ]
      .map(csvCell)
      .join(","),
  );
  return [header.map(csvCell).join(","), ...lines].join("\n");
}

/** Header: analysis,accession,project,experiment,date, then column labels. Values unformatted. */
export function tableToCsv(table: ResultSummaryTable): string {
  const header = [
    "analysis",
    "accession",
    "project",
    "experiment",
    "date",
    ...table.columns.map((column) => column.label),
  ];
  const lines = table.rows.map((row) =>
    [
      row.analysis.name,
      row.analysis.accession,
      row.project?.name ?? "",
      row.experiment?.name ?? "",
      row.analysis.created_at,
      ...table.columns.map((column) => row.results[column.key] ?? ""),
    ]
      .map(csvCell)
      .join(","),
  );
  return [header.map(csvCell).join(","), ...lines].join("\n");
}
