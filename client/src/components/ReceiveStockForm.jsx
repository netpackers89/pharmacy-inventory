import React from 'react';

export const ReceiveStockForm = ({ onSubmit, children }) => (
  <form className="receive-stock-form" onSubmit={onSubmit}>
    <div className="resupply-form-layout">{children}</div>
  </form>
);
