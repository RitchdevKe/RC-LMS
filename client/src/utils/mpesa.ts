/** M-Pesa only moves whole shillings: round the amount due up, but never past what is owed. */
export const mpesaKes = (cents: number, owedCents = Infinity) =>
  Math.min(Math.ceil(cents / 100), Math.floor(owedCents / 100));
