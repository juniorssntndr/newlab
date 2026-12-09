const limaMonth = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Lima',
    year: 'numeric',
    month: 'numeric'
});

export const getPreviousCashMonth = (date = new Date()) => {
    const formatDate = (value) => [
        value.getFullYear(),
        String(value.getMonth() + 1).padStart(2, '0'),
        String(value.getDate()).padStart(2, '0')
    ].join('-');
    const parts = limaMonth.formatToParts(date);
    const year = Number(parts.find(({ type }) => type === 'year').value);
    const month = Number(parts.find(({ type }) => type === 'month').value) - 1;
    return {
        from: formatDate(new Date(year, month - 1, 1)),
        to: formatDate(new Date(year, month, 0))
    };
};
