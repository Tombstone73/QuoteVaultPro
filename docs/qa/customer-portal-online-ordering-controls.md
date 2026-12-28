# Customer Portal online ordering controls

Organization owners and admins manage both settings in **Settings → Customer Portal**. The organization switch pauses or enables storefront checkout. The company switch grants or revokes ordering for that customer. Use the **Online ordering allowed** filter to review opted-in companies. Buyer or Company Admin access and Product Editor ordering approval are still required.

Migration `0307_portal_ordering_permissions` adds two permissions with defaults of `false`. It preserves existing cart contents, storefront product approvals, submitted Orders, and portal access. Existing carts are readable while checkout is paused. Restoring an approved customer's access lets them review the saved cart again.

## Review existing usage before production rollout

Use a read-only connection to the intended database and bind `$1` to the verified organization ID. The results identify accounts with an open configured cart or a submitted storefront Order. Confirm operational use with the shop before scheduling the change. Product approval alone does not establish that an account has used checkout.

```sql
SELECT customer_id,
       COUNT(*) FILTER (WHERE status = 'submitted' AND order_id IS NOT NULL) AS submitted_orders,
       MAX(submitted_at) FILTER (WHERE status = 'submitted' AND order_id IS NOT NULL) AS last_submitted_at,
       COUNT(*) FILTER (WHERE status = 'open' AND jsonb_array_length(lines) > 0) AS open_configured_carts
FROM portal_storefront_carts
WHERE organization_id = $1
  AND ((status = 'submitted' AND order_id IS NOT NULL)
       OR (status = 'open' AND jsonb_array_length(lines) > 0))
GROUP BY customer_id
ORDER BY last_submitted_at DESC NULLS LAST, customer_id;
```

If an account relies on storefront ordering today, include it in the explicit enrollment and coordinate the cutover with its staff owner. The migration does not infer enrollment from historical activity. Confirm the database has applied the migration before opening the pilot. Stage customer permissions while the organization is paused, then enable the organization once the approved cohort and products are ready.
