import { createContext, useContext } from 'react';

/** The currency the book is kept in (`settlement_periods` names it): every amount of the page without one of its own is in it. */
export const BookCurrency = createContext('CHF');
export const useBookCurrency = (): string => useContext(BookCurrency);
