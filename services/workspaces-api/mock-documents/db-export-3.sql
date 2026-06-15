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

INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2001',1,3818.00,'paid','2026-01-01');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2002',2,4292.00,'open','2026-02-02');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2003',3,7422.00,'overdue','2026-03-03');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2004',4,3820.00,'paid','2026-04-04');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2005',5,9031.00,'open','2026-05-05');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2006',6,2972.00,'overdue','2026-06-06');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2007',1,3564.00,'paid','2026-01-07');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2008',2,2568.00,'open','2026-02-08');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2009',3,9204.00,'overdue','2026-03-09');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2010',4,6987.00,'paid','2026-04-10');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2011',5,6340.00,'open','2026-05-11');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2012',6,2830.00,'overdue','2026-06-12');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2013',1,3030.00,'paid','2026-01-13');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2014',2,7137.00,'open','2026-02-14');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2015',3,4896.00,'overdue','2026-03-15');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2016',4,4430.00,'paid','2026-04-16');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2017',5,5138.00,'open','2026-05-17');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2018',6,9130.00,'overdue','2026-06-18');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2019',1,4936.00,'paid','2026-01-19');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2020',2,5891.00,'open','2026-02-20');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2021',3,5688.00,'overdue','2026-03-21');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2022',4,7599.00,'paid','2026-04-22');