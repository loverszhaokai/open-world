import { FileText } from "lucide-react";
import type { AttentionDeliveryDocument, AttentionDeliveryDocumentSource } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { cn } from "../lib/utils";

const SOURCE_LABEL: Record<AttentionDeliveryDocumentSource, string> = {
  linked_in_comment: "交付评论指定",
  latest_updated: "最近更新",
};

const SOURCE_TITLE: Record<AttentionDeliveryDocumentSource, string> = {
  linked_in_comment: "交付人最新评论里链接的文档",
  latest_updated: "交付评论没有链接文档，取这单最近更新的文档",
};

/**
 * Direct link to an issue's deliverable document (PEN-1297), with the reason it
 * was picked so a multi-document issue never silently opens the wrong one.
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
        {document.documentCount > 1 ? ` · 共 ${document.documentCount} 份文档` : ""}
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
      缺成果文档：这单没有附文档，打开任务看评论
    </span>
  );
}
