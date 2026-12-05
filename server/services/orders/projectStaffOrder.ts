export function projectStaffOrder<T extends { carrierAccountNumber?: unknown; createdByUser?: { id: string; firstName?: string | null; lastName?: string | null; email?: string | null } | null }>(order: T) {
  const { createdByUser, carrierAccountNumber: _account, ...fields } = order;
  return { ...fields, ...(createdByUser ? { createdByUser: { id: createdByUser.id, firstName: createdByUser.firstName, lastName: createdByUser.lastName, email: createdByUser.email } } : { createdByUser }) };
}
