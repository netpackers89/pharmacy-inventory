import React from 'react';
import { QrCode, Menu, X, LogOut, Moon, Sun } from 'lucide-react';
import './Header.css';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';

export const Header = ({ onScanClick, toggleSidebar, isSidebarOpen }) => {
  const { user, isGuest, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  return (
    <header className="header">
      <button
        className="sidebar-toggle-btn"
        aria-label={isSidebarOpen ? 'Close navigation' : 'Open navigation'}
        onClick={() => typeof toggleSidebar === 'function' && toggleSidebar()}
      >
        {isSidebarOpen ? <X size={20} /> : <Menu size={20} />}
      </button>

      <div className="header-identity">
        <div className="header-brand" aria-hidden="true">NP</div>
        <span className="header-brand-name">NET-PHARMA</span>
      </div>

      {/* Actions */}
      <div className="header-actions">
        {isGuest && (
          <span className="guest-badge" title="Guest sessions are read-only">
            View Only
          </span>
        )}

        <button
          type="button"
          className="icon-btn"
          onClick={toggleTheme}
          data-tip={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          aria-pressed={theme === 'dark'}
        >
          {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
        </button>

        <button className="icon-btn header-scan-btn" onClick={onScanClick} data-tip="Scan barcode / QR" aria-label="Scan barcode or QR code">
          <QrCode size={17} />
        </button>

        <div className="user-profile">
          <div className="user-avatar-big">{(isGuest ? 'G' : user?.username?.charAt(0).toUpperCase()) || 'P'}</div>
          <div className="user-info">
            <span className="username">{user?.full_name || user?.username || 'User'}</span>
            <span className="role">{isGuest ? 'Guest · read only' : (user?.role || 'Staff')}</span>
          </div>
          <button className="icon-btn header-logout-btn" onClick={logout} data-tip="Sign out" aria-label="Sign out">
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </header>
  );
};
