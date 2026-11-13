import { type ReactElement, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";

import {
  getEntity,
  getProjectMatrix,
  type Entity,
  type MatrixColumn,
  type ProjectMatrix,
} from "../../api/client";
import { entityRoute } from "../entity/entityRoute";
import {
  downloadCsv,
  formatResultValue,
  MATRIX_GROUP_TITLES,
  matrixToCsv,
} from "../results/resultsTable";
import "../browse/browse.css";
import "../results/results.css";
import "./project.css";

// Consecutive columns of one group share a header cell.
function groupSpans(columns: MatrixColumn[]): { group: MatrixColumn["group"]; span: number }[] {
  const spans: { group: MatrixColumn["group"]; span: number }[] = [];
  for (const column of columns) {
    const last = spans.at(-1);
    if (last?.group === column.group) {
      last.span += 1;
    } else {
      spans.push({ group: column.group, span: 1 });
    }
  }
  return spans;
}

/* Fab parameters beside measured and analyzed results, one row per wafer
   and device in the project; each cell links to the record it came from. */
export function ProjectMatrixPage(): ReactElement {
  const { id = "" } = useParams();
  // Loaded state carries the project id it belongs to, so a route change
  // never shows (or exports) the previous project's rows under the new name.
  const [project, setProject] = useState<Entity | null>(null);
  const [loaded, setLoaded] = useState<{ id: string; matrix: ProjectMatrix } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProject(null);
    setLoaded(null);
    setError(null);
    getEntity("project", id)
      .then((response) => {
        if (!cancelled) {
          setProject(response.data);
        }
      })
      // The title falls back to "Project"; the matrix is what matters.
      .catch(() => undefined);
    getProjectMatrix(id)
      .then((matrix) => {
        if (!cancelled) {
          setLoaded({ id, matrix });
        }
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "The matrix could not be loaded.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const matrix = loaded?.id === id ? loaded.matrix : null;
  const title = project?.id === id ? project.name || project.accession : "Project";
  const isEmpty = matrix !== null && (matrix.columns.length === 0 || matrix.rows.length === 0);

  return (
    <section className="page-panel entity-page entity-page--wide project-matrix-page">
      <p className="eyebrow">
        <Link to={entityRoute(id)}>{title}</Link>
      </p>
      <h1>Fab and results matrix</h1>
      <div className="results-toolbar">
        <span className="spacer" />
        <button
          className="secondary-button"
          disabled={!matrix || isEmpty}
          onClick={() =>
            matrix && downloadCsv(matrixToCsv(matrix), `${project?.id === id ? project.accession : "project"}-matrix.csv`)
          }
          type="button"
        >
          Download CSV
        </button>
      </div>
      {error ? <p className="form-message form-message--error">{error}</p> : null}
      {!matrix && !error ? <p className="empty-state">Loading matrix…</p> : null}
      {isEmpty ? (
        <p className="empty-state">
          Nothing to compare yet. The matrix fills from fab step parameters on
          this project's wafers and from the results of wafer measurements,
          device measurements, and analyses.
        </p>
      ) : null}
      {matrix && !isEmpty ? (
        <div className="catalog-table-wrap matrix-wrap">
          <table aria-label="Project matrix" className="catalog-table matrix-table">
            <thead>
              <tr>
                <th className="matrix-sticky" rowSpan={2} scope="col">
                  Record
                </th>
                {groupSpans(matrix.columns).map((span, index) => (
                  <th
                    className={`matrix-group matrix-group--${span.group}`}
                    colSpan={span.span}
                    key={`${span.group}-${index}`}
                    scope="colgroup"
                  >
                    {MATRIX_GROUP_TITLES[span.group]}
                  </th>
                ))}
              </tr>
              <tr>
                {matrix.columns.map((column) => (
                  <th className="results-cell--number" key={column.key} scope="col" title={column.key}>
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {matrix.rows.map((row) => (
                <tr className={`matrix-row--${row.entity_type}`} key={row.id}>
                  {/* A td, not a th, so it takes the catalog's record-name style. */}
                  <td className="matrix-sticky">
                    <Link to={entityRoute(row.id)}>{row.name || row.accession}</Link>
                    <small>
                      {row.entity_type}
                      {row.name ? ` · ${row.accession}` : ""}
                    </small>
                  </td>
                  {matrix.columns.map((column) => {
                    const cell = row.values[column.key];
                    return (
                      <td
                        className={typeof cell?.value === "number" ? "results-cell--number" : undefined}
                        key={column.key}
                      >
                        {cell ? (
                          <Link title={`${String(cell.value)} from ${cell.source.accession}`} to={entityRoute(cell.source.id)}>
                            {formatResultValue(cell.value)}
                          </Link>
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
