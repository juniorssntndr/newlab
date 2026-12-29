import React, { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar.jsx';
import Header from './Header.jsx';
import NotificationToasts from './NotificationToasts.jsx';
import NotificationPermissionModal from './notifications/NotificationPermissionModal.jsx';
import DoctorGiftTicketPopup from './DoctorGiftTicketPopup.jsx';

const Layout = () => {
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [mobileOpen, setMobileOpen] = useState(false);
    const [dashboardReturn, setDashboardReturn] = useState(null);
    const { pathname } = useLocation();

    // Keep the drill-down only for the immediate trip through expenses.
    // Dashboard consumes it in its state initializers, before this effect clears it.
    useEffect(() => {
        if (pathname !== '/caja-gastos') setDashboardReturn(null);
    }, [pathname]);

    return (
        <div className="app-layout">
            <Sidebar
                collapsed={sidebarCollapsed}
                onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
                mobileOpen={mobileOpen}
                onMobileClose={() => setMobileOpen(false)}
            />
            <main className={`app-main ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
                <Header onMenuClick={() => setMobileOpen(true)} />
                <div className="app-content">
                    <Outlet context={{ dashboardReturn, setDashboardReturn }} />
                </div>
            </main>
            <NotificationToasts />
            <NotificationPermissionModal />
            <DoctorGiftTicketPopup />
        </div>
    );
};

export default Layout;
