# Changelog

## 0.2.0

- Attribution takes the service-class fields of the ingest API: `serviceClass`, `planId`, `priority`,
  `preemptible`, `poolId`, `adapterId`, `contractId` and `batchDeadline`, sent as `service_class`,
  `plan_id`, `priority`, `preemptible`, `pool_id`, `adapter_id`, `contract_id` and `batch_deadline`.
  They work in `withContext`, the wrappers, the Vercel middleware and `record({ attribution })`.
- `priority` stays a number, `preemptible` a boolean and `batchDeadline` a date (sent in UTC) through
  nested contexts; before, every attribution value was turned into a string.
- A value the API would refuse is left out of the event instead of losing the event.

## 0.1.0

- First release.
