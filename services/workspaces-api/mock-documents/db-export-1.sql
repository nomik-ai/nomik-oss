-- Northwind Trading Co — database export 2026-06-01
-- schema: public

CREATE TABLE customers (id serial PRIMARY KEY, name text, email text, created_at date);
CREATE TABLE invoices (id text PRIMARY KEY, customer_id int, amount numeric, status text, due_date date);

INSERT INTO customers (id,name,email,created_at) VALUES (1,'Acme Robotics','ap@acme.io','2026-01-01');
INSERT INTO customers (id,name,email,created_at) VALUES (2,'BrightFin Capital','finance@brightfin.co','2026-02-01');
INSERT INTO customers (id,name,email,created_at) VALUES (3,'Verdant Farms Co','accounts@verdantfarms.org','2026-03-01');
INSERT INTO customers (id,name,email,created_at) VALUES (4,'Nimbus Data','billing@nimbusdata.com','2026-04-01');
INSERT INTO customers (id,name,email,created_at) VALUES (5,'Castello Moda Srl','amministrazione@castellomoda.it','2026-05-01');
INSERT INTO customers (id,name,email,created_at) VALUES (6,'Kleinwerk GmbH','rechnung@kleinwerk.de','2026-06-01');

INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2001',1,3811.00,'paid','2026-01-01');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2002',2,2659.00,'open','2026-02-02');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2003',3,4097.00,'overdue','2026-03-03');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2004',4,3154.00,'paid','2026-04-04');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2005',5,6034.00,'open','2026-05-05');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2006',6,7513.00,'overdue','2026-06-06');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2007',1,4805.00,'paid','2026-01-07');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2008',2,4077.00,'open','2026-02-08');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2009',3,9047.00,'overdue','2026-03-09');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2010',4,5953.00,'paid','2026-04-10');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2011',5,7173.00,'open','2026-05-11');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2012',6,8503.00,'overdue','2026-06-12');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2013',1,3447.00,'paid','2026-01-13');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2014',2,8004.00,'open','2026-02-14');