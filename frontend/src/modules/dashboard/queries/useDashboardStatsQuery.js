import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../../../state/AuthContext.jsx';
import { fetchDashboardStats } from '../api/dashboardApi.js';
import { dashboardKeys } from './dashboardKeys.js';

const DASHBOARD_STATS_STALE_TIME = 15 * 1000;

export const useDashboardStatsQuery = () => {
    const { getHeaders, user } = useAuth();

    return useQuery({
        queryKey: [...dashboardKeys.stats(), user?.tipo, user?.id],
        queryFn: () => fetchDashboardStats({ headers: getHeaders() }),
        staleTime: DASHBOARD_STATS_STALE_TIME,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        refetchInterval: 30 * 1000
    });
};
