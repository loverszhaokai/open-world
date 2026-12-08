import { FileText } from "lucide-react";
import type { AttentionDeliveryDocument, AttentionDeliveryDocumentSource } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { cn } from "../lib/utils";

const SOURCE_LABEL: Record<AttentionDeliveryDocumentSource, string> = {
  report: "report",
  latest_updated: "最近更新",
};

const SOURCE_TITLE: Record<AttentionDeliveryDocumentSource, string> = {
  report: "这单有 key 为 report 的文档，优先打开它",
  latest_updated: "这单没有 report 文档，打开最近更新的那份",
};

/**
 * Direct link to an issue's deliverable document (PEN-1297; rule from PEN-1298:
 * `report` first, else the most recently updated), with the reason it was
 * picked and 另有 N 份 when the issue has more documents.
 * Shared by delivery cards, review cards and the 最近交付 lookup.
 */
export function DeliveryDocumentLink({ document, className }: { document: AttentionDeliveryDocument; className?: string }) {
  return (
    <span
      className={cn("inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs", className)}
      data-testid="delivery-document"
      data-delivery-document-key={document.key}
      data-delivery-document-source={document.source}
    >
      <Link
        to={document.href}
        className="inline-flex min-w-0 items-center gap-1 font-medium text-primary hover:underline"
        onClick={(event) => event.stopPropagation()}
      >
        <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="truncate">{document.title?.trim() || document.key}</span>
      </Link>
      <span className="text-(length:--text-nano) text-muted-foreground" title={SOURCE_TITLE[document.source]}>
        {SOURCE_LABEL[document.source]}
        {document.documentCount > 1 ? ` · 另有 ${document.documentCount - 1} 份` : ""}
      </span>
    </span>
  );
}

/** Shown where a deliverable link is expected but the issue has no document. */
export function MissingDeliveryDocument({ className }: { className?: string }) {
  return (
    <span
      className={cn("inline-flex items-center gap-1 text-xs font-medium text-destructive", className)}
      data-testid="delivery-document-missing"
    >
      <FileText className="h-3.5 w-3.5" aria-hidden />
      无成果文档
    </span>
  );
}
