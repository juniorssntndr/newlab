import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useAuth } from '../../../state/AuthContext.jsx';
import { fetchFinanceMovements } from '../api/financeApi.js';
import { financeKeys } from './financeKeys.js';

export const useFinanceMovementsQuery = ({ filters }) => {
    const { getHeaders } = useAuth();

    return useQuery({
        queryKey: financeKeys.movementList(filters),
        queryFn: () => fetchFinanceMovements({ filters, headers: getHeaders() }),
        placeholderData: (previousData) => previousData
    });
};

const EXPENSE_PAGE_SIZE = 100;

export const useFinanceExpenseCategoryQuery = ({ category, from, to }) => {
    const { getHeaders } = useAuth();
    const filters = { tipo: 'egreso', categoria_gasto: category, from, to };

    return useInfiniteQuery({
        queryKey: [...financeKeys.movements(), 'expense-category', filters],
        initialPageParam: 0,
        enabled: Boolean(category),
        queryFn: async ({ pageParam: offset }) => {
            const rows = await fetchFinanceMovements({
                filters: { ...filters, limit: EXPENSE_PAGE_SIZE + 1, offset },
                headers: getHeaders()
            });
            return { rows: rows.slice(0, EXPENSE_PAGE_SIZE), hasMore: rows.length > EXPENSE_PAGE_SIZE };
        },
        getNextPageParam: (lastPage, _pages, lastOffset) =>
            lastPage.hasMore ? lastOffset + EXPENSE_PAGE_SIZE : undefined
    });
};
