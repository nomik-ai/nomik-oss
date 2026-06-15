import { Button, Card, CardContent, Badge, Icon, LoadingState, StateBanner, EmptyState, StatusChip, Spinner } from '@nomik/ui'
import { FileSearch, XCircle } from 'lucide-react'
import { useReviewLog } from '../hooks/useReviewLog'
import { extractApiErrorMessage } from '@/shared/api/extractError'

// The operator's data-access trail: every review-tier (data-category) connector
// action an agent ran — which agent touched what PII/CRM/doc, when, with what
// outcome. Read-only; the records are written automatically when a data-category
// action executes under human-on-the-loop. Sits with the governance surfaces.
export function ReviewLog() {
  const { reviews, isLoading, error, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } = useReviewLog()
  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 font-medium">
            <Icon icon={FileSearch} size="sm" className="text-primary" /> Data-access log
          </div>
          <p className="text-sm text-muted-foreground">
            Every review-tier data action your agents ran — which agent read or exported what, when, and the outcome.
          </p>
        </div>

        {isLoading && <LoadingState label="Loading data-access log…" />}
        {error && <StateBanner tone="error" title="Couldn't load the data-access log" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: () => void refetch() }} />}
        {!isLoading && !error && reviews.length === 0 && (
          <EmptyState
            icon={FileSearch}
            title="No data-access events yet"
            description="Entries appear here when an agent reads or exports PII, CRM, or documents."
            variant="bare"
          />
        )}

        {reviews.length > 0 && (
          <div className="space-y-1.5">
            {reviews.map((r) => (
              <div key={r.id} className="space-y-0.5">
                <div className="flex items-center gap-3 text-sm">
                  <span className="tabular-nums text-muted-foreground whitespace-nowrap">
                    {r.at.slice(0, 16).replace('T', ' ')}
                  </span>
                  <span className="font-medium whitespace-nowrap">{r.agentDisplayName ?? 'Agent'}</span>
                  <span className="flex-1 truncate text-muted-foreground">
                    {r.summary ?? [r.connectorKind, r.actionName].filter(Boolean).join(' ')}
                  </span>
                  <Badge variant="secondary">{r.riskCategory}</Badge>
                  <StatusChip status={r.status === 'failed' ? 'error' : 'ok'} />
                </div>
                {r.status === 'failed' && r.failureDetail && (
                  <p className="flex items-center gap-1 pl-0 text-xs text-destructive truncate" title={r.failureDetail} aria-label={`Failure: ${r.failureDetail}`}>
                    <Icon icon={XCircle} aria-hidden size="xs" className="shrink-0" />
                    {r.failureDetail}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}

        {hasNextPage && (
          <div className="pt-1">
            <Button variant="outline" size="sm" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
              {isFetchingNextPage && <Spinner size="sm" className="mr-2" />}Load more
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
