import React from "react";
import { cx } from "./cx.ts";

export interface TableProps extends Omit<React.TableHTMLAttributes<HTMLTableElement>, "style"> {
  /** Class for the scrolling wrapper (layout); `className` goes on the table. */
  wrapperClassName?: string;
  /** Visible caption above the table. */
  caption?: React.ReactNode;
}

/** Class wrappers only: `ds-table` inside a horizontally scrolling wrapper. Use native thead/tbody/tr. */
export function Table({ wrapperClassName, className, caption, children, ...rest }: TableProps): JSX.Element {
  return (
    <div className={cx("ds-table-wrap", wrapperClassName)}>
      <table {...rest} className={cx("ds-table", className)}>
        {caption != null && <caption>{caption}</caption>}
        {children}
      </table>
    </div>
  );
}

/** Column header. `numeric` right-aligns it with the number font. */
export function Th({ numeric, className, scope = "col", ...rest }: Omit<React.ThHTMLAttributes<HTMLTableCellElement>, "style"> & { numeric?: boolean }): JSX.Element {
  return <th {...rest} scope={scope} className={cx(numeric && "is-num", className)} />;
}

/** Cell. `numeric` right-aligns it with the number font. */
export function Td({ numeric, className, ...rest }: Omit<React.TdHTMLAttributes<HTMLTableCellElement>, "style"> & { numeric?: boolean }): JSX.Element {
  return <td {...rest} className={cx(numeric && "is-num", className)} />;
}
