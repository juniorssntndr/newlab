export const makeDashboardController = ({ dashboardService }) => ({
    getStats: async (req, res, next) => {
        try {
            const data = await dashboardService.getStats({ role: req.user?.tipo });
            res.set('Cache-Control', 'private, no-store');
            return res.json(data);
        } catch (error) {
            next(error);
        }
    },
    getFinance: async (req, res, next) => {
        try {
            const data = await dashboardService.getFinance({ query: req.query });
            return res.json(data);
        } catch (error) {
            next(error);
        }
    }
});
