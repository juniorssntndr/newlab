import { useMutation, useQueryClient } from '@tanstack/react-query';
import { updateIncomeVoucher } from '../api/financeApi.js';
import { financeKeys } from '../queries/financeKeys.js';

export const useUpdateIncomeVoucherMutation = () => {
    const queryClient = useQueryClient();

    return useMutation({
        mutationFn: updateIncomeVoucher,
        onSuccess: () => queryClient.invalidateQueries({ queryKey: financeKeys.movements() })
    });
};
