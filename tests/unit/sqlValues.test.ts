import {
	NULL_TEXT_LITERAL,
	quoteLiteral,
	toSqlText,
} from '../../nodes/Exasol/operations/shared/sqlValues';

describe('NULL_TEXT_LITERAL', () => {
	it('types the NULL literal as VARCHAR', () => {
		expect(NULL_TEXT_LITERAL).toBe('CAST(NULL AS VARCHAR(2000000))');
	});
});

describe('toSqlText()', () => {
	it('converts null and undefined to null', () => {
		expect(toSqlText(null, 'C')).toBeNull();
		expect(toSqlText(undefined, 'C')).toBeNull();
	});

	it('passes a string through unchanged, including an empty one', () => {
		expect(toSqlText("O'Brien", 'C')).toBe("O'Brien");
		expect(toSqlText('', 'C')).toBe('');
	});

	it('converts a number to its decimal text', () => {
		expect(toSqlText(42, 'C')).toBe('42');
		expect(toSqlText(-3.5, 'C')).toBe('-3.5');
		// Exponent notation, which Exasol also reads as a number (checked against DECIMAL and DOUBLE).
		expect(toSqlText(1e21, 'C')).toBe('1e+21');
	});

	it('converts a bigint to its decimal text', () => {
		expect(toSqlText(BigInt('12345678901234567890'), 'C')).toBe('12345678901234567890');
	});

	it('rejects a non-finite number, naming the column', () => {
		expect(() => toSqlText(Infinity, 'PRICE')).toThrow(
			/^Value for column "PRICE" is a non-finite number \(Infinity\), which Exasol can't store\.$/,
		);
		expect(() => toSqlText(NaN, 'PRICE')).toThrow(
			/^Value for column "PRICE" is a non-finite number \(NaN\)/,
		);
	});

	it('converts a boolean to true/false', () => {
		expect(toSqlText(true, 'C')).toBe('true');
		expect(toSqlText(false, 'C')).toBe('false');
	});

	it('converts a Date to an Exasol timestamp in UTC', () => {
		expect(toSqlText(new Date('2024-01-15T10:30:00.123Z'), 'C')).toBe('2024-01-15 10:30:00.123');
		expect(toSqlText(new Date('2024-01-15T10:30:00.000Z'), 'C')).toBe('2024-01-15 10:30:00.000');
	});

	it('rejects an invalid Date, naming the column and row', () => {
		expect(() => toSqlText(new Date('not a date'), 'D', 3)).toThrow(
			/^Value for column "D" in row 3 is an invalid date\.$/,
		);
	});

	// A stand-in with the same marker property and members as a Luxon DateTime, which n8n passes
	// for expressions like {{ $now }}; the node doesn't depend on luxon itself. toFormat() records
	// the format and returns the wall-clock text a DateTime in Europe/Berlin would return for it.
	function luxonLike(isValid: boolean) {
		const formats: string[] = [];
		const toFormat = (format: string) => {
			formats.push(format);
			return '2025-01-15 00:00:00.123';
		};
		return { value: { isLuxonDateTime: true, isValid, toFormat }, formats };
	}

	// Its own zone, not UTC: in UTC, midnight in Berlin is '2025-01-14 23:00:00.123', which a DATE
	// column would store as the day before.
	it('converts a Luxon DateTime to an Exasol timestamp in its own time zone', () => {
		const { value, formats } = luxonLike(true);

		expect(toSqlText(value, 'C')).toBe('2025-01-15 00:00:00.123');
		expect(formats).toEqual(['yyyy-MM-dd HH:mm:ss.SSS']);
	});

	it('rejects an invalid Luxon DateTime', () => {
		expect(() => toSqlText(luxonLike(false).value, 'D')).toThrow(
			/^Value for column "D" is an invalid date\.$/,
		);
	});

	it('rejects a plain object, naming the column and suggesting JSON.stringify', () => {
		expect(() => toSqlText({ a: 1 }, 'META', 0)).toThrow(
			/^Value for column "META" in row 0 is of type object, which can't be written to a column as is\. To store it as JSON text, convert it with JSON\.stringify\(\) in an expression, e\.g\. \{\{ JSON\.stringify\(\$json\.meta\) \}\}\.$/,
		);
	});

	it('rejects an array', () => {
		expect(() => toSqlText(['a', 'b'], 'TAGS')).toThrow(
			/^Value for column "TAGS" is an array, which can't be written to a column as is\./,
		);
	});

	it('rejects an object that only looks partly like a Luxon DateTime', () => {
		expect(() => toSqlText({ isLuxonDateTime: true }, 'C')).toThrow(
			/^Value for column "C" is of type object/,
		);
	});

	it('rejects a function or symbol', () => {
		expect(() => toSqlText(() => 1, 'C')).toThrow(/^Value for column "C" is of type function/);
		expect(() => toSqlText(Symbol('s'), 'C')).toThrow(/^Value for column "C" is of type symbol/);
	});
});

describe('quoteLiteral()', () => {
	it('renders null and undefined as the NULL keyword', () => {
		expect(quoteLiteral(null, 'C')).toBe('NULL');
		expect(quoteLiteral(undefined, 'C')).toBe('NULL');
	});

	// Quoted, so a VARCHAR column compares as text: "K" = 5 matched '05' and '5.0' too.
	it('quotes a number', () => {
		expect(quoteLiteral(42, 'C')).toBe("'42'");
		expect(quoteLiteral(-3.5, 'C')).toBe("'-3.5'");
	});

	// Keywords, which Exasol also converts to a numeric column (1/0); the text 'true' it doesn't.
	it('renders a boolean as the TRUE/FALSE keyword', () => {
		expect(quoteLiteral(true, 'C')).toBe('TRUE');
		expect(quoteLiteral(false, 'C')).toBe('FALSE');
	});

	it('quotes a string and escapes an embedded single quote by doubling it', () => {
		expect(quoteLiteral("O'Brien", 'C')).toBe("'O''Brien'");
	});

	it('quotes a Date as an Exasol timestamp', () => {
		expect(quoteLiteral(new Date('2024-01-15T10:30:00.123Z'), 'C')).toBe(
			"'2024-01-15 10:30:00.123'",
		);
	});

	it('rejects what toSqlText() rejects', () => {
		expect(() => quoteLiteral({ a: 1 }, 'META', 2)).toThrow(
			/^Value for column "META" in row 2 is of type object/,
		);
	});
});
